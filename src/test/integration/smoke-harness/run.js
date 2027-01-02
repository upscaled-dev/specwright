"use strict";

const { writeFileSync } = require("node:fs");
const vscode = require("vscode");

exports.activate = async function activate() {
  const result = process.env.SPECWRIGHT_WORKBENCH_RESULT;
  if (!result) {return;}
  try {
    await require("../../../../out/test/integration/smoke").run();
    writeFileSync(result, "passed");
  } catch (error) {
    writeFileSync(result, error.stack ?? String(error));
  } finally {
    await vscode.commands.executeCommand("workbench.action.quit");
  }
};
