import {
  WEBVIEW_TEXT_LIMIT,
  type BoardClientMessage,
  type BoardHostMessage,
  type BoardPageMeta,
  type BoardRenderMessage,
  type BoardSectionMeta,
  type BoardTestLink,
  type BoardVerb,
  type SelectableScenarioCard,
  type SelectableTestCard,
} from "../protocol";
import { installBoardTables } from "./board-tables";

export function installBoard(): void {
  type MappingSection = "untraced" | "available" | "mapped";
  type CollapsibleSection = "available" | "mapped";
  type MappingAction = Extract<BoardClientMessage, { type: "createTestSet" | "addToTestSet" | "createTestPlan" | "addToTestPlan" }>["type"];
  type RowAction = Extract<BoardClientMessage, { type: "pushText" | "unlink" | "linkStory" }>;
  interface MappingElements {
    readonly name: MappingSection;
    readonly count: HTMLElement;
    readonly cards: HTMLElement;
    readonly search: HTMLInputElement;
    readonly paginator: HTMLElement;
  }
  const element = <T extends HTMLElement>(id: string): T => {
    const found = document.getElementById(id);
    if (!found) {throw new Error(`Missing board element: ${id}`);}
    return found as T;
  };
  const search = element<HTMLInputElement>('search');
  const scopeSelect = element<HTMLSelectElement>('scope-select');
  const scenarioCards = element<HTMLElement>('scenario-cards');
  const createTests = element<HTMLButtonElement>('create-tests');
  const createExecution = element<HTMLButtonElement>('create-execution');
  const scenarioActionHelper = element<HTMLElement>('scenario-action-helper');
  const mappingActionButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-mapping-action]')];
  const mappingActionHelpers = [...document.querySelectorAll<HTMLElement>('[data-mapping-helper]')];
  const availableCards = element<HTMLElement>('available-cards');
  const mappedCards = element<HTMLElement>('mapped-cards');
  const scenarioCount = element<HTMLElement>('scenario-count');
  const availableCount = element<HTMLElement>('available-count');
  const mappedCount = element<HTMLElement>('mapped-count');
  const scenarioSearch = element<HTMLInputElement>('scenario-search');
  const availableSearch = element<HTMLInputElement>('available-search');
  const mappedSearch = element<HTMLInputElement>('mapped-search');
  const scenarioPaginator = element<HTMLElement>('scenario-paginator');
  const availablePaginator = element<HTMLElement>('available-paginator');
  const mappedPaginator = element<HTMLElement>('mapped-paginator');
  const pageSizeSelect = element<HTMLSelectElement>('page-size-select');
  const matrixPaginator = element<HTMLElement>('matrix-paginator');
  const syncNow = element<HTMLButtonElement>('sync-now');
  const syncNowTooltip = element<HTMLElement>('sync-now-tooltip');
  const syncScope = element<HTMLButtonElement>('sync-scope');
  const syncScopeTooltip = element<HTMLElement>('sync-scope-tooltip');
  const syncStrip = element<HTMLElement>('sync-strip');
  const syncStripText = element<HTMLElement>('sync-strip-text');
  const staleNotice = element<HTMLElement>('board-stale');
  const tables = installBoardTables();
  for (const box of [search, scenarioSearch, availableSearch, mappedSearch]) {box.maxLength = WEBVIEW_TEXT_LIMIT;}
  search.dataset["focusKey"] = "board-search";
  scenarioSearch.dataset["focusKey"] = "untraced-search";
  availableSearch.dataset["focusKey"] = "available-search";
  mappedSearch.dataset["focusKey"] = "mapped-search";
  pageSizeSelect.dataset["focusKey"] = "page-size";
  syncNow.dataset["focusKey"] = "sync";
  syncNow.dataset["focusFallback"] = "page-size";

  const savedCollapsed = window.__spec.state()["mappingCollapsed"];
  const collapsed = new Set<CollapsibleSection>(
    Array.isArray(savedCollapsed)
      ? savedCollapsed.filter((item): item is CollapsibleSection => item === "available" || item === "mapped")
      : []
  );
  const collapsible = (section: CollapsibleSection): { toggle: HTMLButtonElement; content: HTMLElement } => ({
    toggle: element<HTMLButtonElement>(`${section}-toggle`),
    content: element<HTMLElement>(`${section}-content`),
  });
  const collapsibleSections: Record<CollapsibleSection, { toggle: HTMLButtonElement; content: HTMLElement }> = {
    available: collapsible("available"),
    mapped: collapsible("mapped"),
  };
  const selectAllBoxes: Record<CollapsibleSection, HTMLInputElement> = {
    available: element<HTMLInputElement>("available-select-all"),
    mapped: element<HTMLInputElement>("mapped-select-all"),
  };

  function renderCollapsed(section: CollapsibleSection): void {
    const controls = collapsibleSections[section];
    const isCollapsed = collapsed.has(section);
    controls.toggle.setAttribute("aria-expanded", String(!isCollapsed));
    controls.content.hidden = isCollapsed;
  }

  function toggleSection(section: CollapsibleSection): void {
    if (collapsed.has(section)) {collapsed.delete(section);} else {collapsed.add(section);}
    renderCollapsed(section);
    window.__spec.saveState({ mappingCollapsed: [...collapsed] });
  }

  for (const section of ["available", "mapped"] as const) {
    const controls = collapsibleSections[section];
    controls.toggle.dataset["focusKey"] = `${section}-toggle`;
    controls.toggle.addEventListener("click", () => {toggleSection(section);});
    renderCollapsed(section);
    // The list's select-all posts the box's new state, like a card's own checkbox: a mixed box lands on
    // checked, so it selects the rest of the list, and a full one clears it. The host owns the scope.
    const box = selectAllBoxes[section];
    box.dataset["focusKey"] = `select-all:${section}`;
    box.dataset["focusFallback"] = `${section}-search`;
    box.addEventListener("change", () => {
      window.__spec.post('board', { type: 'select-scope', section, on: box.checked });
    });
  }

  // A scenario card carries kind 'scenario' + its drop id; a test card kind 'test' + its key. A drop is
  // valid only across the two kinds, so a scenario lands on any test card and an available test on a
  // scenario, never like on like. The drop normalizes both directions to {scenario, key}.
  let dragged: { kind: "scenario" | "test"; id: string } | undefined;
  let keyboardScenarios: string[] = [];
  let keyboardTests: string[] = [];

  function keyboardLink(label: string, scenario: string, key: string, focusFallback: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pill-button';
    button.textContent = label;
    button.dataset["focusKey"] = `link:${scenario}:${key}`;
    button.dataset["focusFallback"] = focusFallback;
    button.addEventListener('click', () => {
      window.__spec.post('board', { type: 'drop', scenario, key });
    });
    return button;
  }
  function clearDropTargets(): void {
    const marked = document.querySelectorAll('.drop-target');
    marked.forEach((item) => item.classList.remove('drop-target'));
  }
  function isLinkDrag(kind: "scenario" | "test"): boolean {
    return dragged !== undefined && dragged.kind !== kind;
  }
  function wireCardDrag(el: HTMLElement, kind: "scenario" | "test", id: string, draggable: boolean): void {
    if (draggable) {
      el.draggable = true;
      el.addEventListener('dragstart', (e) => {
        dragged = { kind, id };
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'link'; }
      });
      el.addEventListener('dragend', () => { dragged = undefined; clearDropTargets(); });
    }
    el.addEventListener('dragover', (e) => {
      if (isLinkDrag(kind)) {
        e.preventDefault();
        if (e.dataTransfer) { e.dataTransfer.dropEffect = 'link'; }
        el.classList.add('drop-target');
      }
    });
    el.addEventListener('dragleave', () => { el.classList.remove('drop-target'); });
    el.addEventListener('drop', (e) => {
      if (!isLinkDrag(kind)) { return; }
      e.preventDefault();
      el.classList.remove('drop-target');
      const activeDrag = dragged;
      if (!activeDrag) {return;}
      const scenario = activeDrag.kind === 'scenario' ? activeDrag.id : id;
      const key = activeDrag.kind === 'scenario' ? id : activeDrag.id;
      window.__spec.post('board', { type: 'drop', scenario, key });
      dragged = undefined;
    });
  }

  function pillEl(text: string): HTMLSpanElement {
    const el = document.createElement('span');
    el.className = 'pill';
    el.textContent = text;
    return el;
  }

  function pillsEl(pills: readonly string[]): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = 'pills';
    for (const pill of pills) { wrap.appendChild(pillEl(pill)); }
    return wrap;
  }

  // A card's secondary line: one line, ellipsized when it does not fit, with the whole text on hover so
  // a truncated path is still readable.
  function metaEl(text: string): HTMLDivElement {
    const el = document.createElement('div');
    el.className = 'meta';
    el.textContent = text;
    el.title = text;
    return el;
  }

  // Carried by the render, not read off the search box: the host filtered these lists against its own
  // query, and a snapshot-driven render can arrive before a keystroke or a clear reaches it.
  let filtering = false;

  // The scope selector's options, All Projects first. The host owns the list and the selection, so this
  // repaints both on every render rather than tracking either.
  function renderScope(projects: readonly string[], project: string, overflow = 0): void {
    scopeSelect.textContent = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All projects';
    scopeSelect.appendChild(all);
    for (const key of projects) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = key;
      scopeSelect.appendChild(option);
    }
    if (overflow > 0) {
      const notice = document.createElement('option');
      notice.disabled = true;
      notice.textContent = `${overflow} more ${overflow === 1 ? "project" : "projects"}. Use All projects to filter by key.`;
      scopeSelect.appendChild(notice);
    }
    scopeSelect.value = project;
  }

  // A section's empty line. The host passes whether that section is being filtered (its own column search
  // or the header one), so a section emptied by a query says that instead of its nothing-to-map text. The
  // flag is host-supplied per section and never read off the input boxes, which would race the render.
  function emptyEl(text: string, isFiltering: boolean): HTMLDivElement {
    const el = document.createElement('div');
    el.className = 'empty';
    el.textContent = isFiltering ? 'No matches.' : text;
    return el;
  }

  // A create verb, painted from the host's decision: label, enabled, and the tooltip that says what a
  // disabled button is waiting for.
  function renderVerb(button: HTMLButtonElement, verb: BoardVerb, fallback: string): void {
    button.textContent = verb.label || fallback;
    button.disabled = verb.enabled !== true;
    button.title = verb.hint || '';
  }

  // A toolbar verb. Not `renderVerb`: a disabled button gets no native `title` tooltip, and the hint
  // matters most while the button is dead, so these carry the same hover span the icon verbs use.
  function renderStripVerb(button: HTMLButtonElement, tooltip: HTMLElement, verb: BoardVerb, fallback: string): void {
    const label = verb.label || fallback;
    button.textContent = label;
    button.disabled = verb.enabled !== true;
    // Never empty: a tooltip node with no text is a node with no accessible name.
    tooltip.textContent = verb.hint || label;
  }

  // Icon actions keep their static SVG; only state and accessible words change on a render.
  function renderIconVerb(button: HTMLButtonElement, verb: BoardVerb, fallback: string): void {
    const label = verb.label || fallback;
    const hint = verb.hint || '';
    const tooltip = hint ? `${label  }. ${  hint}` : label;
    button.disabled = verb.enabled !== true;
    button.setAttribute('aria-label', label);
    if (button.nextElementSibling) {button.nextElementSibling.textContent = tooltip;}
  }

  function mappingAction(action: string | undefined): MappingAction | undefined {
    if (action === 'createTestSet' || action === 'addToTestSet' || action === 'createTestPlan' || action === 'addToTestPlan') {
      return action;
    }
    return undefined;
  }

  function mappingVerb(action: MappingAction, msg: BoardRenderMessage): BoardVerb {
    return action === 'createTestSet' ? msg.testSetVerb
      : action === 'addToTestSet' ? msg.addToTestSetVerb
        : action === 'createTestPlan' ? msg.testPlanVerb
          : msg.addToTestPlanVerb;
  }

  // A card's checkbox. The host owns both selections, so this posts the box's new state under its
  // target and paints whatever comes back on the next render.
  function selectBox(target: "scenario" | "test", id: string, label: string, checked: boolean): HTMLInputElement {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = checked === true;
    check.setAttribute('aria-label', label);
    check.dataset["focusKey"] = `${target}:${id}`;
    check.addEventListener('change', () => {
      window.__spec.post('board', { type: 'select', target, id, on: check.checked });
    });
    return check;
  }

  function issueLink(key: string, focusKey: string, fallback: string, label = key): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'key-link';
    button.textContent = label;
    button.title = `Open ${key} in the tracker.`;
    button.dataset["focusKey"] = focusKey;
    button.dataset["focusFallback"] = fallback;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      window.__spec.post('board', { type: 'open', key });
    });
    return button;
  }

  function storyLinks(keys: readonly string[], owner: string): HTMLElement | undefined {
    if (keys.length === 0) { return undefined; }
    const links = document.createElement('div');
    links.className = 'meta';
    keys.forEach((key, index) => {
      if (index > 0) { links.appendChild(document.createTextNode(', ')); }
      links.appendChild(issueLink(key, `open-story:${owner}:${key}`, owner, `Open story ${key}`));
    });
    return links;
  }

  function paintScenarioCards(container: HTMLElement, cards: readonly SelectableScenarioCard[]): void {
    for (const card of cards) {
      const el = document.createElement('div');
      el.className = 'card';
      const head = document.createElement('div');
      head.className = 'pick';
      head.appendChild(selectBox('scenario', card.dropId, `Select scenario ${  card.name}`, card.selected));
      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = card.name;
      head.appendChild(title);
      el.appendChild(head);
      el.appendChild(metaEl(card.location));
      const stories = storyLinks(card.reqKeys, `scenario:${card.dropId}`);
      if (stories) { el.appendChild(stories); }
      if (card.pills.length > 0) { el.appendChild(pillsEl(card.pills)); }
      const actions = document.createElement('div');
      actions.className = 'row-actions';
      appendStoryActions(actions, card.name, card.dropId);
      el.appendChild(actions);
      if (keyboardTests[0]) {el.appendChild(keyboardLink('Link to selected test', card.dropId, keyboardTests[0], `scenario:${card.dropId}`));}
      wireCardDrag(el, 'scenario', card.dropId, true);
      container.appendChild(el);
    }
  }

  function rowAction(label: string, name: string, message: RowAction, title = label): HTMLButtonElement {
    const { type, scenario, key } = message;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill-button';
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute('aria-label', type === 'linkStory' ? `${label} for ${name}` : `${label} scenario ${name}`);
    const action = type === 'linkStory' ? `${type}:${message.mode}` : type;
    btn.dataset["focusKey"] = `${action}:${scenario}:${key ?? ""}`;
    btn.dataset["focusFallback"] = key === undefined ? `scenario:${scenario}` : `test:${key}`;
    btn.addEventListener('click', () => {
      window.__spec.post('board', message);
    });
    return btn;
  }

  function appendStoryActions(actions: HTMLElement, name: string, scenario: string, key?: string): void {
    const row = key === undefined ? { scenario } : { scenario, key };
    actions.append(
      rowAction('Link to story', name, { type: 'linkStory', mode: 'story', ...row }),
      rowAction('Link to acceptance criterion', name, { type: 'linkStory', mode: 'criterion', ...row })
    );
  }

  function linkRow(link: BoardTestLink, key: string): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'link-row';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = link.name;
    name.appendChild(metaEl(link.location));
    row.appendChild(name);
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const target = { scenario: link.unlinkId, key };
    actions.append(
      rowAction('Push', link.name, { type: 'pushText', ...target }, 'Sends the local text of this scenario to the test.'),
      rowAction('Unlink', link.name, { type: 'unlink', ...target }, 'Removes only this test link.')
    );
    appendStoryActions(actions, link.name, link.unlinkId, key);
    row.appendChild(actions);
    return row;
  }

  // A right-column test card. Only the available group's cards drag onto a scenario; every card, available
  // or mapped, still accepts a dropped scenario, since a test can carry several.
  function paintTestCards(container: HTMLElement, cards: readonly SelectableTestCard[], draggable: boolean): void {
    for (const card of cards) {
      const el = document.createElement('div');
      el.className = 'card';
      const head = document.createElement('div');
      head.className = 'pick';
      head.appendChild(selectBox('test', card.key, `Select test ${  card.key}`, card.selected));
      const title = document.createElement('div');
      title.className = 'title key';
      title.appendChild(issueLink(card.key, `open:${card.key}`, `test:${card.key}`));
      head.appendChild(title);
      el.appendChild(head);
      if (card.summary) { el.appendChild(metaEl(card.summary)); }
      const stories = storyLinks(card.reqKeys, `test:${card.key}`);
      if (stories) { el.appendChild(stories); }
      if (card.pills.length > 0) { el.appendChild(pillsEl(card.pills)); }
      for (const link of card.links) { el.appendChild(linkRow(link, card.key)); }
      if (keyboardScenarios[0]) {el.appendChild(keyboardLink('Link selected scenario', keyboardScenarios[0], card.key, `test:${card.key}`));}
      wireCardDrag(el, 'test', card.key, draggable);
      container.appendChild(el);
    }
  }

  // A section's paginator: a prev/next pair the host clamps (so a button only disables at its end) and a
  // "12-24 of 130" range over the filtered set. An empty section carries no range, so the row never reads
  // a window over nothing; the empty state under it says why.
  function pageButton(label: string, section: MappingSection | "matrix", step: "prev" | "next", disabled: boolean): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill-button';
    btn.textContent = label;
    btn.disabled = disabled;
    btn.dataset["focusKey"] = `page:${section}:${step}`;
    btn.dataset["focusFallback"] = section === "matrix" ? "board-search" : `${section}-search`;
    btn.addEventListener('click', () => {
      window.__spec.post('board', { type: 'page', section, step });
    });
    return btn;
  }

  function renderPaginator(container: HTMLElement, section: MappingSection | "matrix", meta: BoardPageMeta): void {
    container.textContent = '';
    if (meta.filtered === 0) { return; }
    const first = meta.page * meta.pageSize + 1;
    const last = Math.min(first + meta.pageSize - 1, meta.filtered);
    const range = document.createElement('span');
    range.className = 'range';
    range.textContent = `${first  }-${  last  } of ${  meta.filtered}`;
    container.appendChild(pageButton('Prev', section, 'prev', meta.page <= 0));
    container.appendChild(range);
    container.appendChild(pageButton('Next', section, 'next', meta.page >= meta.pageCount - 1));
  }

  // One card-list section's shared chrome: its header count from the honest total, its search box echoed
  // only when it is not focused so a repaint never jumps a mid-type cursor, its empty state read from the
  // host's per-section filtering flag, and its paginator. The cards are the caller's to paint, since a
  // scenario card and a test card share only this frame.
  function paintSection<T>(
    section: MappingElements,
    cards: readonly T[],
    meta: BoardSectionMeta,
    empty: HTMLElement,
    paintCards: (container: HTMLElement, cards: readonly T[]) => void
  ): void {
    section.count.textContent = `(${  meta.total  })`;
    if (document.activeElement !== section.search) { section.search.value = meta.query; }
    section.cards.textContent = '';
    if (meta.filtered === 0) {
      section.cards.appendChild(empty);
    } else {
      paintCards(section.cards, cards);
    }
    renderPaginator(section.paginator, section.name, meta);
  }

  const mapping: Record<MappingSection, MappingElements> = {
    untraced: { name: 'untraced', count: scenarioCount, cards: scenarioCards, search: scenarioSearch, paginator: scenarioPaginator },
    available: { name: 'available', count: availableCount, cards: availableCards, search: availableSearch, paginator: availablePaginator },
    mapped: { name: 'mapped', count: mappedCount, cards: mappedCards, search: mappedSearch, paginator: mappedPaginator },
  };

  // A list's select-all box, painted from the host's count over the whole filtered list. The mixed state
  // has no HTML attribute, so it is set as a property; an empty list has nothing to select, so its box
  // goes dead rather than toggling itself straight back.
  function renderSelectAll(section: CollapsibleSection, meta: BoardSectionMeta): void {
    const box = selectAllBoxes[section];
    box.checked = meta.selection === 'all';
    box.indeterminate = meta.selection === 'some';
    box.disabled = meta.filtered === 0;
  }

  function canRestoreFocus(item: HTMLElement): boolean {
    return !(item instanceof HTMLButtonElement || item instanceof HTMLInputElement || item instanceof HTMLSelectElement) || !item.disabled;
  }

  // A repaint replaces or disables the control the keyboard is on, so focus is read before it and put back after.
  function keepingFocus(paint: () => void): void {
    const focusKey = document.activeElement instanceof HTMLElement ? document.activeElement.dataset["focusKey"] : undefined;
    const focusFallback = document.activeElement instanceof HTMLElement ? document.activeElement.dataset["focusFallback"] : undefined;
    paint();
    if (focusKey) {
      const candidates = [...document.querySelectorAll<HTMLElement>("[data-focus-key]")];
      const target = candidates.find((item) => item.dataset["focusKey"] === focusKey && canRestoreFocus(item)) ??
        candidates.find((item) => item.dataset["focusKey"] === focusFallback && canRestoreFocus(item)) ?? scenarioSearch;
      target.focus();
    }
  }

  function renderMapping(msg: BoardRenderMessage): void {
    keyboardScenarios = msg.scenarios.filter((card) => card.selected).map((card) => card.dropId);
    keyboardTests = [...msg.available, ...msg.mapped].filter((card) => card.selected).map((card) => card.key);
    const sections = msg.sections;
    paintSection(mapping.untraced, msg.scenarios, sections.untraced, emptyEl('No untraced scenarios.', sections.untraced.filtering), paintScenarioCards);
    const availableEmpty = emptyEl(msg.availableEmptyText, sections.available.filtering);
    paintSection(mapping.available, msg.available, sections.available, availableEmpty, (container, cards) => paintTestCards(container, cards, true));
    paintSection(mapping.mapped, msg.mapped, sections.mapped, emptyEl('No mapped tests yet.', sections.mapped.filtering), (container, cards) => paintTestCards(container, cards, false));
    renderSelectAll('available', sections.available);
    renderSelectAll('mapped', sections.mapped);
    pageSizeSelect.value = String(msg.pageSize);
  }

  // The strip sits above the panes, so a sync reads the same on every tab. The host owns its words: an
  // empty text clears it, and so does every render, so a finished or failed sync cannot strand it.
  function renderSyncProgress(text: string): void {
    syncStripText.textContent = text;
    syncStrip.hidden = text === '';
  }

  search.addEventListener('input', () => { window.__spec.post('board', { type: 'search', value: search.value }); });
  scopeSelect.addEventListener('change', () => { window.__spec.post('board', { type: 'scope', project: scopeSelect.value }); });
  scenarioSearch.addEventListener('input', () => { window.__spec.post('board', { type: 'columnSearch', section: 'untraced', value: scenarioSearch.value }); });
  availableSearch.addEventListener('input', () => { window.__spec.post('board', { type: 'columnSearch', section: 'available', value: availableSearch.value }); });
  mappedSearch.addEventListener('input', () => { window.__spec.post('board', { type: 'columnSearch', section: 'mapped', value: mappedSearch.value }); });
  pageSizeSelect.addEventListener('change', () => { window.__spec.post('board', { type: 'pageSize', size: Number(pageSizeSelect.value) }); });
  syncNow.addEventListener('click', () => { window.__spec.post('board', { type: 'sync' }); });
  syncScope.addEventListener('click', () => { window.__spec.post('board', { type: 'selectSyncProjects' }); });
  createTests.addEventListener('click', () => { window.__spec.post('board', { type: 'bulkCreate' }); });
  for (const button of mappingActionButtons) {
    const action = mappingAction(button.dataset['mappingAction']);
    if (action) {button.addEventListener('click', () => { window.__spec.post('board', { type: action }); });}
  }
  createExecution.addEventListener('click', () => { window.__spec.post('board', { type: 'createTestExecution' }); });

  function renderBoard(msg: BoardRenderMessage): void {
    staleNotice.hidden = true;
    filtering = msg.filtering;
    renderScope(msg.projects, msg.project, msg.projectOverflow);
    renderIconVerb(createTests, msg.createVerb, 'Create tests');
    for (const button of mappingActionButtons) {
      const action = mappingAction(button.dataset['mappingAction']);
      if (action) {renderIconVerb(button, mappingVerb(action, msg), button.getAttribute('aria-label') ?? '');}
    }
    renderVerb(createExecution, msg.executionVerb, 'Create Execution');
    renderStripVerb(syncNow, syncNowTooltip, msg.syncVerb, 'Sync');
    renderStripVerb(syncScope, syncScopeTooltip, msg.syncScopeVerb, 'Select projects...');
    scenarioActionHelper.textContent = msg.untracedHelper;
    for (const helper of mappingActionHelpers) {helper.textContent = msg.mappingHelper;}
    renderMapping(msg);
    tables.renderMatrix(msg.matrix, filtering);
    renderPaginator(matrixPaginator, "matrix", msg.matrixPage);
    tables.renderExecutions(msg.executions, filtering);
    renderSyncProgress('');
  }

  // The rows on screen are no longer the host's, so everything that acts on them goes dead until the next
  // render rebuilds it. Sync is the way out, so it follows the host even here.
  function renderStale(syncVerb: BoardVerb | undefined): void {
    staleNotice.hidden = false;
    const rowControls = '.card button, .card input, .select-all, .icon-verb, #create-execution, .older-cell button';
    for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(rowControls)) {control.disabled = true;}
    for (const card of document.querySelectorAll<HTMLElement>('.card')) {card.draggable = false;}
    for (const link of document.querySelectorAll('#executions-rows .link')) {link.removeAttribute('href');}
    dragged = undefined;
    clearDropTargets();
    if (syncVerb) {renderStripVerb(syncNow, syncNowTooltip, syncVerb, 'Sync');}
    renderSyncProgress('');
  }

  window.__spec.register('board', (msg: BoardHostMessage) => {
    if (msg.type === 'render') {
      keepingFocus(() => renderBoard(msg));
    } else if (msg.type === 'stale') {
      keepingFocus(() => renderStale(msg.syncVerb));
    } else if (msg.type === 'syncProgress') {
      renderSyncProgress(msg.text);
    }
  });
}
