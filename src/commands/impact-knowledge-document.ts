export const impactKnowledgeDocument = `<section id="impact-knowledge" class="workspace-panel" aria-labelledby="impact-knowledge-heading" hidden>
  <h2 id="impact-knowledge-heading">Team knowledge</h2>
  <div class="row">
    <label>Project <input id="impact-knowledge-project" maxlength="32" placeholder="SHOP"></label>
    <label>Domain <input id="impact-knowledge-domain" maxlength="32" placeholder="payments"></label>
    <button id="impact-knowledge-load" type="button" class="workspace-action workspace-action--quiet">Load approved knowledge</button>
  </div>
  <label><input id="impact-knowledge-use" type="checkbox"> Use approved knowledge in this review</label>
  <p id="impact-knowledge-status" role="status"></p>
  <div id="impact-knowledge-versions"></div>
  <div class="row">
    <label>Term <input id="impact-knowledge-term" maxlength="32"></label>
    <label>Alternative <input id="impact-knowledge-alternative" maxlength="32"></label>
  </div>
  <label>Offline defect history path (optional)
    <input id="impact-knowledge-history" maxlength="512" placeholder=".specwright/defects.json">
  </label>
  <button id="impact-knowledge-review" type="button" class="workspace-action workspace-action--quiet">Review proposal</button>
  <div id="impact-knowledge-proposals" aria-live="polite"></div>
  <div id="impact-knowledge-decision" hidden>
    <label>Reviewer correction (private) <input id="impact-knowledge-correction" maxlength="512"></label>
    <button id="impact-knowledge-add-correction" type="button" class="workspace-action workspace-action--quiet">Add correction</button>
    <label>Relationship
      <select id="impact-knowledge-relationship">
        <option value="">Choose a relationship</option>
        <option value="equivalent">Equivalent</option>
        <option value="related">Related</option>
        <option value="distinct">Distinct</option>
      </select>
    </label>
    <button id="impact-knowledge-approve" type="button" class="workspace-action workspace-action--primary">Approve glossary decision</button>
  </div>
  <h3>Business rule</h3>
  <div class="row">
    <label>Capability <input id="impact-knowledge-capability" maxlength="80"></label>
    <label>Criterion <input id="impact-knowledge-criterion" maxlength="96" placeholder="@AC_SHOP-142_1"></label>
  </div>
  <label>Rule wording <textarea id="impact-knowledge-rule" maxlength="512" rows="2"></textarea></label>
  <button id="impact-knowledge-approve-rule" type="button" class="workspace-action workspace-action--quiet">Review business rule</button>
</section>`;
