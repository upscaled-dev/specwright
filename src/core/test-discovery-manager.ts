import * as vscode from "vscode";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { ExtensionConfig } from "./extension-config";
import { CacheEntry, DiscoveryOptions } from "../types";
import { featureDiscovery } from "../utils/feature-paths";

export class TestDiscoveryManager {
  private cache = new Map<string, CacheEntry<string[]>>();
  private readonly inFlight = new Map<string, symbol>();
  private readonly DEFAULT_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
  private readonly MAX_CACHE_SIZE = 100; // Maximum number of cache entries
  private logger: Logger;
  private config: ExtensionConfig;

  constructor(logger: Logger, config: ExtensionConfig) {
    this.logger = logger;
    this.config = config;
  }

  public static create(logger: Logger, config: ExtensionConfig): TestDiscoveryManager {
    return new TestDiscoveryManager(logger, config);
  }

  /**
   * Discover test files with intelligent caching
   */
  public async discoverTestFiles(
    options: DiscoveryOptions = {}
  ): Promise<string[]> {
    const discoveryStartedAt = Date.now();
    const {
      maxCacheAge = this.DEFAULT_CACHE_TTL,
      forceRefresh = false,
    } = options;

    const discovery = featureDiscovery(this.config.testFilePattern, options.pattern);
    const cacheKey = discovery.key;
    const ticket = Symbol();

    try {
      // Check cache first (unless force refresh is requested)
      if (!forceRefresh) {
        const cached = this.cache.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < maxCacheAge) {
          this.logger.debug("Using cached test discovery results", {
            fileCount: cached.data.length,
            cacheAge: Date.now() - cached.timestamp,
            durationMs: Date.now() - discoveryStartedAt,
          });
          return cached.data;
        }
      }

      this.logger.info("Discovering test files", { forceRefresh });

      // Perform file discovery
      this.inFlight.set(cacheKey, ticket);
      const uris = vscode.workspace.workspaceFolders?.length
        ? await discovery.find((message) => this.logger.warn(message))
        : [];
      const files = uris.map((file) => file.fsPath);

      // Cache the results
      if (this.inFlight.get(cacheKey) === ticket) {
        this.cache.set(cacheKey, {
          timestamp: Date.now(),
          data: files,
        });
      }

      // Cleanup old cache entries if we exceed max size
      this.cleanupCache();

      this.logger.info("Test discovery completed", {
        fileCount: files.length,
        durationMs: Date.now() - discoveryStartedAt,
      });

      return files;
    } catch (error) {
      this.logger.error("Failed to discover test files", {
        error: errMsg(error),
        durationMs: Date.now() - discoveryStartedAt,
      });
      throw error;
    } finally {
      if (this.inFlight.get(cacheKey) === ticket) {this.inFlight.delete(cacheKey);}
    }
  }

  /**
   * Clean up expired cache entries and limit cache size
   */
  private cleanupCache(): void {
    const now = Date.now();
    const entriesToDelete: string[] = [];

    // Find expired entries
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.timestamp > this.DEFAULT_CACHE_TTL) {
        entriesToDelete.push(key);
      }
    }

    // Delete expired entries
    for (const key of entriesToDelete) {
      this.cache.delete(key);
    }

    // If still over max size, delete oldest entries
    if (this.cache.size > this.MAX_CACHE_SIZE) {
      const sortedEntries = Array.from(this.cache.entries()).sort(
        (a, b) => a[1].timestamp - b[1].timestamp
      );

      const entriesToRemove = sortedEntries.slice(
        0,
        this.cache.size - this.MAX_CACHE_SIZE
      );
      for (const [key] of entriesToRemove) {
        this.cache.delete(key);
      }
    }

    if (entriesToDelete.length > 0 || this.cache.size > this.MAX_CACHE_SIZE) {
      this.logger.debug("Cache cleanup completed", {
        deletedEntries: entriesToDelete.length,
        remainingEntries: this.cache.size,
      });
    }
  }

  /**
   * Clear all cached data
   */
  public clearCache(): void {
    const cacheSize = this.cache.size;
    this.cache.clear();
    this.inFlight.clear();
    this.logger.info("Cache cleared", { previousSize: cacheSize });
  }


  /**
   * Dispose of the manager and clean up resources
   */
  public dispose(): void {
    try {
      this.logger.info("Disposing test discovery manager");
      this.clearCache();
      this.logger.info("Test discovery manager disposed successfully");
    } catch (error) {
      this.logger.error("Failed to dispose test discovery manager", { error });
    }
  }
}
