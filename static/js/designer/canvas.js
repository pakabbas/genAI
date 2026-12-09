import { defaultNodeSize, nextId } from "./diagram-types.js?v=2.7.9-autofit-add";

const SEQUENCE_MESSAGE_TYPES = new Set(["message", "async_message", "return_message"]);
const QUICK_ADD_SKIP_TYPES = new Set([
  "pool",
  "lane",
  "system_boundary",
  "package",
  "fragment",
  "note",
  "text_box",
]);
const QUICK_ADD_SIDES = ["top", "right", "bottom", "left"];
const QUICK_ADD_ARROW_SVG = {
  top: '<path d="M10 14V6M6 9l4-4 4 4"/>',
  right: '<path d="M6 10h8M11 6l4 4-4 4"/>',
  bottom: '<path d="M10 6v8M6 11l4 4 4-4"/>',
  left: '<path d="M14 10H6M9 6l-4 4 4 4"/>',
};

export class DiagramCanvas {
  constructor(container, options = {}) {
    this.container = container;
    this.onChange = options.onChange || (() => {});
    this.onSelectionChange = options.onSelectionChange || (() => {});
    this.onContextMenu = options.onContextMenu || (() => {});
    this.onRequestRename = options.onRequestRename || (() => {});
    this.getToolboxNodeItems = options.getToolboxNodeItems || (() => []);
    this.getDefaultEdgeType = options.getDefaultEdgeType || (() => "connector");
    this.getShapeGlyphHtml = options.getShapeGlyphHtml || (() => "");
    this.onQuickAddComplete = options.onQuickAddComplete || (() => {});
    this.applyPublicConfig(options.publicConfig || {});

    this.diagram = {
      diagram_type: "flowchart",
      title: "Untitled Diagram",
      nodes: [],
      edges: [],
      drilldowns: [],
    };

    this.view = { x: 0, y: 0, scale: 1 };
    this.selectedIds = new Set();
    this.highlightIds = new Set();
    this.highlightColor = null;
    this.activeDrillDownId = null;
    this.mode = "select"; // select | connect | pan
    this.connectFrom = null;
    this.pendingEdgeType = "association";
    this.dragState = null;
    this.marqueeState = null;
    this._dropTargetEdgeId = null;
    this.panState = null;
    this._spacePanActive = false;
    this._history = [];
    this._historyIndex = -1;
    this._hoveredNodeId = null;
    this._quickAddNodeId = null;
    this._quickAddHideTimer = 0;
    this._quickAddPicker = null;
    this._lastQuickAddShape = null;
    this._buildDom();
    this._bindEvents();
    this.render();
  }

  applyPublicConfig(cfg = {}) {
    const prevGrid = this.GRID;
    this.GRID = Number(cfg["canvas.grid"]) || 20;
    this.MIN_ZOOM = Number(cfg["canvas.zoom_min"]) || 0.25;
    this.MAX_ZOOM = Number(cfg["canvas.zoom_max"]) || 2.5;
    this.MAX_UNDO = Number(cfg["canvas.undo_depth"]) || 48;
    this.SPAWN_STEP_X = Number(cfg["canvas.spawn_step_x"]) || 160;
    this.SPAWN_STEP_Y =
      cfg["canvas.spawn_step_y"] != null && cfg["canvas.spawn_step_y"] !== ""
        ? Number(cfg["canvas.spawn_step_y"])
        : 80;
    this.SEQUENCE_START_Y = Number(cfg["sequence.start_y"]) || 88;
    this.SEQUENCE_STEP = Number(cfg["sequence.step"]) || 52;
    this.LIFELINE_PADDING = Number(cfg["sequence.lifeline_padding"]) || 80;
    this.BASE_FONT = Number(cfg["canvas.base_font"]) || 9.5;
    if (this.defs && prevGrid != null && prevGrid !== this.GRID) this.rebuildGrid();
  }

  rebuildGrid() {
    if (!this.defs) return;
    this._buildMarkers();
    this.render();
  }

  _buildDom() {
    this.container.innerHTML = "";
    this.container.classList.add("designer-canvas-root");

    this.viewport = document.createElement("div");
    this.viewport.className = "designer-viewport";

    this.svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.svg.setAttribute("class", "designer-svg");
    this.svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");

    this.defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    this._buildMarkers();
    this.svg.appendChild(this.defs);

    this.gridLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.gridLayer.setAttribute("class", "layer-grid");
    this.edgesLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.edgesLayer.setAttribute("class", "layer-edges");
    this.nodesLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.nodesLayer.setAttribute("class", "layer-nodes");
    this.overlayLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.overlayLayer.setAttribute("class", "layer-overlay");

    this.worldLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.worldLayer.setAttribute("class", "diagram-world");
    this.worldLayer.append(this.gridLayer, this.edgesLayer, this.nodesLayer, this.overlayLayer);
    this.svg.appendChild(this.worldLayer);
    this.viewport.appendChild(this.svg);

    this.quickAddHost = document.createElement("div");
    this.quickAddHost.className = "quick-add-host";
    this.quickAddHost.setAttribute("aria-hidden", "true");
    this.viewport.appendChild(this.quickAddHost);

    this.container.appendChild(this.viewport);
  }

  _resetHistory() {
    const snap = JSON.stringify(this.diagram);
    this._history = [snap];
    this._historyIndex = 0;
  }

  _saveUndoPoint() {
    const snap = JSON.stringify(this.diagram);
    this._history = this._history.slice(0, this._historyIndex + 1);
    // Dedupe: tip already matches current diagram (avoids double-Undo no-op).
    if (this._history[this._historyIndex] === snap) return;
    this._history.push(snap);
    if (this._history.length > this.MAX_UNDO) {
      this._history.shift();
    } else {
      this._historyIndex += 1;
    }
  }

  undo() {
    if (!this._history?.length) return false;
    const current = JSON.stringify(this.diagram);
    // Mutations save the pre-change snapshot at the tip; restore that first.
    if (current !== this._history[this._historyIndex]) {
      this.diagram = JSON.parse(this._history[this._historyIndex]);
    } else {
      if (this._historyIndex <= 0) return false;
      this._historyIndex -= 1;
      this.diagram = JSON.parse(this._history[this._historyIndex]);
    }
    this.selectedIds.clear();
    this.connectFrom = null;
    this.render();
    this.onChange(this.getDiagram());
    this.onSelectionChange(this.getSelection());
    return true;
  }

  _buildMarkers() {
    const defs = this.defs;
    defs.innerHTML = "";

    const gridPattern = document.createElementNS("http://www.w3.org/2000/svg", "pattern");
    gridPattern.setAttribute("id", "grid");
    gridPattern.setAttribute("width", String(this.GRID));
    gridPattern.setAttribute("height", String(this.GRID));
    gridPattern.setAttribute("patternUnits", "userSpaceOnUse");
    const gridPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    gridPath.setAttribute("d", `M ${this.GRID} 0 L 0 0 0 ${this.GRID}`);
    gridPath.setAttribute("fill", "none");
    gridPath.setAttribute("stroke", "#e8ecf4");
    gridPath.setAttribute("stroke-width", "1");
    gridPattern.appendChild(gridPath);
    defs.appendChild(gridPattern);

    const arrow = document.createElementNS("http://www.w3.org/2000/svg", "marker");
    arrow.setAttribute("id", "arrow");
    arrow.setAttribute("viewBox", "0 0 10 10");
    arrow.setAttribute("refX", "9");
    arrow.setAttribute("refY", "5");
    arrow.setAttribute("markerWidth", "6");
    arrow.setAttribute("markerHeight", "6");
    arrow.setAttribute("orient", "auto-start-reverse");
    const arrowPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arrowPath.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
    arrowPath.setAttribute("fill", "#1e293b");
    arrow.appendChild(arrowPath);
    defs.appendChild(arrow);

    const diamond = document.createElementNS("http://www.w3.org/2000/svg", "marker");
    diamond.setAttribute("id", "diamond-end");
    diamond.setAttribute("viewBox", "0 0 10 10");
    diamond.setAttribute("refX", "5");
    diamond.setAttribute("refY", "5");
    diamond.setAttribute("markerWidth", "8");
    diamond.setAttribute("markerHeight", "8");
    diamond.setAttribute("orient", "auto");
    const diamondPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    diamondPath.setAttribute("d", "M 5 0 L 10 5 L 5 10 L 0 5 Z");
    diamondPath.setAttribute("fill", "#fff");
    diamondPath.setAttribute("stroke", "#1e293b");
    diamondPath.setAttribute("stroke-width", "1.5");
    diamond.appendChild(diamondPath);
    defs.appendChild(diamond);

    const diamondFilled = document.createElementNS("http://www.w3.org/2000/svg", "marker");
    diamondFilled.setAttribute("id", "diamond-filled");
    diamondFilled.setAttribute("viewBox", "0 0 10 10");
    diamondFilled.setAttribute("refX", "5");
    diamondFilled.setAttribute("refY", "5");
    diamondFilled.setAttribute("markerWidth", "8");
    diamondFilled.setAttribute("markerHeight", "8");
    diamondFilled.setAttribute("orient", "auto");
    const diamondFilledPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    diamondFilledPath.setAttribute("d", "M 5 0 L 10 5 L 5 10 L 0 5 Z");
    diamondFilledPath.setAttribute("fill", "#1e293b");
    diamondFilled.appendChild(diamondFilledPath);
    defs.appendChild(diamondFilled);

    const triangle = document.createElementNS("http://www.w3.org/2000/svg", "marker");
    triangle.setAttribute("id", "triangle-hollow");
    triangle.setAttribute("viewBox", "0 0 10 10");
    triangle.setAttribute("refX", "9");
    triangle.setAttribute("refY", "5");
    triangle.setAttribute("markerWidth", "7");
    triangle.setAttribute("markerHeight", "7");
    triangle.setAttribute("orient", "auto");
    const trianglePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    trianglePath.setAttribute("d", "M 0 0 L 10 5 L 0 10 Z");
    trianglePath.setAttribute("fill", "#fff");
    trianglePath.setAttribute("stroke", "#1e293b");
    trianglePath.setAttribute("stroke-width", "1.5");
    triangle.appendChild(trianglePath);
    defs.appendChild(triangle);

    const openArrow = document.createElementNS("http://www.w3.org/2000/svg", "marker");
    openArrow.setAttribute("id", "arrow-open");
    openArrow.setAttribute("viewBox", "0 0 10 10");
    openArrow.setAttribute("refX", "9");
    openArrow.setAttribute("refY", "5");
    openArrow.setAttribute("markerWidth", "7");
    openArrow.setAttribute("markerHeight", "7");
    openArrow.setAttribute("orient", "auto-start-reverse");
    const openPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    openPath.setAttribute("d", "M 0 0 L 10 5 L 0 10");
    openPath.setAttribute("fill", "none");
    openPath.setAttribute("stroke", "#1e293b");
    openPath.setAttribute("stroke-width", "1.5");
    openArrow.appendChild(openPath);
    defs.appendChild(openArrow);

    // Crow's-foot: tip at entity border (refX); prongs fan TOWARD the entity (+x).
    // *-start variants use auto-start-reverse so marker-start is not drawn backwards.
    const addCf = (id, builders, orient = "auto") => {
      const m = document.createElementNS("http://www.w3.org/2000/svg", "marker");
      m.setAttribute("id", id);
      m.setAttribute("viewBox", "0 0 24 24");
      m.setAttribute("refX", "20");
      m.setAttribute("refY", "12");
      m.setAttribute("markerUnits", "strokeWidth");
      m.setAttribute("markerWidth", "11");
      m.setAttribute("markerHeight", "11");
      m.setAttribute("orient", orient);
      m.setAttribute("overflow", "visible");
      builders(m);
      defs.appendChild(m);
    };
    const strokePath = (m, d) => {
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", d);
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", "#0f172a");
      p.setAttribute("stroke-width", "2.25");
      p.setAttribute("stroke-linecap", "round");
      p.setAttribute("stroke-linejoin", "round");
      m.appendChild(p);
    };
    const fillCircle = (m, cx, cy, r) => {
      const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      c.setAttribute("cx", String(cx));
      c.setAttribute("cy", String(cy));
      c.setAttribute("r", String(r));
      c.setAttribute("fill", "#fff");
      c.setAttribute("stroke", "#0f172a");
      c.setAttribute("stroke-width", "2.25");
      m.appendChild(c);
    };
    const crowEnd = (m) => strokePath(m, "M 8 12 L 20 4 M 8 12 L 20 12 M 8 12 L 20 20");
    const oneEnd = (m) => strokePath(m, "M 18 2 L 18 22");
    const oneManyEnd = (m) => {
      strokePath(m, "M 16 4 L 16 20");
      strokePath(m, "M 6 12 L 20 4 M 6 12 L 20 12 M 6 12 L 20 20");
    };
    const zeroOneEnd = (m) => {
      fillCircle(m, 8, 12, 4);
      strokePath(m, "M 18 4 L 18 20");
    };
    const zeroManyEnd = (m) => {
      fillCircle(m, 7, 12, 4);
      strokePath(m, "M 10 12 L 20 4 M 10 12 L 20 12 M 10 12 L 20 20");
    };
    for (const [id, builder] of [
      ["cf-one", oneEnd],
      ["cf-many", crowEnd],
      ["cf-one-many", oneManyEnd],
      ["cf-zero-one", zeroOneEnd],
      ["cf-zero-many", zeroManyEnd],
    ]) {
      addCf(id, builder, "auto");
      addCf(`${id}-start`, builder, "auto-start-reverse");
    }
  }

  _bindEvents() {
    this.viewport.addEventListener("wheel", (e) => this._onWheel(e), { passive: false });
    this.svg.addEventListener("mousedown", (e) => this._onMouseDown(e));
    this.svg.addEventListener("dblclick", (e) => this._onDoubleClick(e));
    this.viewport.addEventListener("contextmenu", (e) => this._onContextMenu(e));
    window.addEventListener("mousemove", (e) => this._onMouseMove(e));
    window.addEventListener("mouseup", (e) => this._onMouseUp(e));
    window.addEventListener("keydown", (e) => this._onKeyDown(e));
    window.addEventListener("keyup", (e) => this._onKeyUp(e));
    window.addEventListener("blur", () => this._endSpacePan());
    document.addEventListener("mousedown", (e) => this._onDocumentMouseDownQuickAdd(e), true);

    if (typeof ResizeObserver !== "undefined") {
      this._resizeObserver = new ResizeObserver(() => {
        if (this.diagram.nodes.length) this.scheduleFitToContent();
      });
      this._resizeObserver.observe(this.viewport);
    }
  }

  _isPanGesture(e) {
    return (
      e.button === 1 ||
      (e.button === 0 && (e.altKey || this.mode === "pan" || this._spacePanActive))
    );
  }

  _syncPanChrome() {
    const panCursor = this.mode === "pan" || this._spacePanActive;
    this.viewport.classList.toggle("mode-pan", panCursor);
    this.viewport.classList.toggle("is-panning", Boolean(this.panState));
  }

  _endSpacePan() {
    if (!this._spacePanActive) return;
    this._spacePanActive = false;
    this._syncPanChrome();
  }

  setDiagram(diagram) {
    this.diagram = JSON.parse(JSON.stringify(diagram));
    if (!Array.isArray(this.diagram.drilldowns)) this.diagram.drilldowns = [];
    this.selectedIds.clear();
    this.clearDrillDownHighlight();
    this.connectFrom = null;
    this._resetHistory();
    this.render();
    this.onChange(this.getDiagram());
    this.onSelectionChange(this.getSelection());
  }

  /** Load diagram after normalizing to toolbox shapes (from AI or import). */
  loadNormalizedDiagram(diagram) {
    this.setDiagram(diagram);
  }

  getDiagram() {
    if (!Array.isArray(this.diagram.drilldowns)) this.diagram.drilldowns = [];
    return JSON.parse(JSON.stringify(this.diagram));
  }

  getSelection() {
    return {
      nodes: this.diagram.nodes.filter((n) => this.selectedIds.has(n.id)),
      edges: this.diagram.edges.filter((e) => this.selectedIds.has(e.id)),
    };
  }

  getDrilldowns() {
    if (!Array.isArray(this.diagram.drilldowns)) this.diagram.drilldowns = [];
    return this.diagram.drilldowns;
  }

  clearDrillDownHighlight() {
    this.highlightIds = new Set();
    this.highlightColor = null;
    this.activeDrillDownId = null;
  }

  setDrillDownHighlight(dd, { focus = true } = {}) {
    if (!dd) {
      this.clearDrillDownHighlight();
      this.render();
      return;
    }
    this.activeDrillDownId = dd.id;
    this.highlightColor = dd.color || "#2563eb";
    this.highlightIds = new Set([...(dd.nodeIds || []), ...(dd.edgeIds || [])]);
    this.render();
    if (focus) this.focusDrillDownHighlight(dd);
  }

  /**
   * Subtle zoom + center on a drill-down's highlighted nodes (source shapes).
   * Eases back to the default view first, then into a ~12% zoom-in (~500ms total).
   */
  focusDrillDownHighlight(dd) {
    const nodeIdSet = new Set((dd?.nodeIds || []).map(String));
    let nodes = this.diagram.nodes.filter((n) => nodeIdSet.has(String(n.id)));
    if (!nodes.length && Array.isArray(dd?.edgeIds) && dd.edgeIds.length) {
      const edgeIdSet = new Set(dd.edgeIds.map(String));
      const linked = new Set();
      for (const edge of this.diagram.edges) {
        if (!edgeIdSet.has(String(edge.id))) continue;
        if (edge.from) linked.add(String(edge.from));
        if (edge.to) linked.add(String(edge.to));
      }
      nodes = this.diagram.nodes.filter((n) => linked.has(String(n.id)));
    }
    if (!nodes.length) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + (n.width || 0));
      maxY = Math.max(maxY, n.y + (n.height || 0));
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const rect = this.viewport.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;

    // Match resetView() defaults, then zoom 12% from that baseline.
    const defaultView = { x: 40, y: 40, scale: 1 };
    const focusScale = Math.min(this.MAX_ZOOM, Math.max(this.MIN_ZOOM, defaultView.scale * 1.12));
    const focusView = {
      scale: focusScale,
      x: rect.width / 2 - cx * focusScale,
      y: rect.height / 2 - cy * focusScale,
    };

    // ~500ms total: ease to default, then ease into the focused zoom.
    this._animateViewTo(defaultView, 200, () => {
      this._animateViewTo(focusView, 300);
    });
  }

  _cancelViewAnimation() {
    if (this._viewAnimFrame) {
      cancelAnimationFrame(this._viewAnimFrame);
      this._viewAnimFrame = 0;
    }
  }

  _animateViewTo(to, durationMs = 500, onDone) {
    this._cancelViewAnimation();
    const from = { x: this.view.x, y: this.view.y, scale: this.view.scale };
    const start = performance.now();
    const easeOutCubic = (t) => 1 - (1 - t) ** 3;

    const step = (now) => {
      const t = Math.min(1, (now - start) / Math.max(durationMs, 1));
      const e = easeOutCubic(t);
      this.view.x = from.x + (to.x - from.x) * e;
      this.view.y = from.y + (to.y - from.y) * e;
      this.view.scale = from.scale + (to.scale - from.scale) * e;
      this._applyViewTransform();
      if (t < 1) {
        this._viewAnimFrame = requestAnimationFrame(step);
      } else {
        this._viewAnimFrame = 0;
        this.view.x = to.x;
        this.view.y = to.y;
        this.view.scale = to.scale;
        this._applyViewTransform();
        if (typeof onDone === "function") onDone();
      }
    };
    this._viewAnimFrame = requestAnimationFrame(step);
  }

  addDrillDown({ name, color, category, description, nodeIds, edgeIds }) {
    if (!Array.isArray(this.diagram.drilldowns)) this.diagram.drilldowns = [];
    this._saveUndoPoint();
    const dd = {
      id: nextId("dd", this.diagram.drilldowns),
      name: String(name || "").trim() || "Untitled Drill Down",
      color: String(color || "#2563eb").trim() || "#2563eb",
      category: String(category || "").trim(),
      description: String(description || ""),
      nodeIds: [...new Set((nodeIds || []).map(String))],
      edgeIds: [...new Set((edgeIds || []).map(String))],
    };
    this.diagram.drilldowns.push(dd);
    this.onChange(this.getDiagram());
    return dd;
  }

  updateDrillDown(id, patch = {}) {
    if (!Array.isArray(this.diagram.drilldowns)) return null;
    const dd = this.diagram.drilldowns.find((item) => item.id === id);
    if (!dd) return null;
    this._saveUndoPoint();
    if (patch.name != null) dd.name = String(patch.name).trim() || dd.name;
    if (patch.color != null) dd.color = String(patch.color).trim() || dd.color;
    if (patch.category != null) dd.category = String(patch.category).trim();
    if (patch.description != null) dd.description = String(patch.description);
    if (this.activeDrillDownId === id) this.setDrillDownHighlight(dd, { focus: false });
    else this.render();
    this.onChange(this.getDiagram());
    return dd;
  }

  deleteDrillDown(id) {
    if (!Array.isArray(this.diagram.drilldowns)) return false;
    const next = this.diagram.drilldowns.filter((item) => item.id !== id);
    if (next.length === this.diagram.drilldowns.length) return false;
    this._saveUndoPoint();
    this.diagram.drilldowns = next;
    if (this.activeDrillDownId === id) this.clearDrillDownHighlight();
    this.render();
    this.onChange(this.getDiagram());
    return true;
  }

  _pruneDrilldowns() {
    if (!Array.isArray(this.diagram.drilldowns) || !this.diagram.drilldowns.length) return;
    const nodeIds = new Set(this.diagram.nodes.map((n) => n.id));
    const edgeIds = new Set(this.diagram.edges.map((e) => e.id));
    this.diagram.drilldowns = this.diagram.drilldowns
      .map((dd) => ({
        ...dd,
        nodeIds: (dd.nodeIds || []).filter((id) => nodeIds.has(id)),
        edgeIds: (dd.edgeIds || []).filter((id) => edgeIds.has(id)),
      }))
      .filter((dd) => (dd.nodeIds && dd.nodeIds.length) || (dd.edgeIds && dd.edgeIds.length));
    if (this.activeDrillDownId && !this.diagram.drilldowns.some((d) => d.id === this.activeDrillDownId)) {
      this.clearDrillDownHighlight();
    } else if (this.activeDrillDownId) {
      const active = this.diagram.drilldowns.find((d) => d.id === this.activeDrillDownId);
      if (active) {
        this.highlightIds = new Set([...(active.nodeIds || []), ...(active.edgeIds || [])]);
        this.highlightColor = active.color || this.highlightColor;
      }
    }
  }

  setMode(mode, edgeType = null) {
    this.mode = mode;
    if (edgeType) this.pendingEdgeType = edgeType;
    this.connectFrom = null;
    this.viewport.classList.toggle("mode-connect", mode === "connect");
    this._syncPanChrome();
  }

  setDiagramType(type) {
    this.diagram.diagram_type = type;
    // Do not notify onChange — type switches are handled by the app shell
    // and must not flip the dirty flag by themselves.
  }

  addNode(type, label = "", x = 120, y = 120, opts = {}) {
    if (!opts.skipUndo) this._saveUndoPoint();
    let [w, h] = defaultNodeSize(type);
    const view = this._viewportWorldRect();

    // Pool/Lane: always from visible viewport centre; nest Lane inside an existing Pool.
    if (type === "pool" && !opts.exact) {
      const maxW = Math.max(420, Math.min(w, view.width - 48));
      const maxH = Math.max(220, Math.min(h, view.height - 48));
      w = maxW;
      h = maxH;
      x = view.cx - w / 2;
      y = view.cy - h / 2;
    } else if (type === "lane" && !opts.exact) {
      const pool = this.diagram.nodes.find((n) => n.type === "pool");
      if (pool) {
        const lanes = this.diagram.nodes.filter((n) => n.type === "lane");
        w = Math.max(200, (pool.width || w) - 80);
        h = Math.min(h, Math.max(120, (pool.height || 400) / Math.max(2, lanes.length + 2)));
        x = pool.x + 40;
        y = pool.y + 48 + lanes.length * (h + 16);
      } else {
        w = Math.min(w, Math.max(280, view.width - 80));
        h = Math.min(h, Math.max(120, view.height * 0.35));
        x = view.cx - w / 2;
        y = view.cy - h / 2;
      }
    }

    let nx = Math.round((Number.isFinite(x) ? x : view.cx - w / 2) / this.GRID) * this.GRID;
    let ny = Math.round((Number.isFinite(y) ? y : view.cy - h / 2) / this.GRID) * this.GRID;

    if (["pool", "lane"].includes(type) || opts.clampViewport) {
      const clamped = this._clampSpawnToViewport(nx, ny, w, h);
      nx = clamped.x;
      ny = clamped.y;
    }

    // Palette drops: step by spawn_step (default ~160); wrap using visible viewport width.
    if (!opts.exact && !["pool", "lane"].includes(type)) {
      const stepX = Math.max(10, Number(this.SPAWN_STEP_X) || 160);
      const stepY = Math.max(0, Number.isFinite(this.SPAWN_STEP_Y) ? this.SPAWN_STEP_Y : 80);
      const rowStep = stepY > 0 ? stepY : Math.round(h + 24);
      const originX = nx;
      const maxX = view.right - w - 16;
      let guard = 0;
      while (guard < 80 && this._spawnOverlaps(nx, ny, w, h)) {
        nx += stepX;
        if (nx > maxX) {
          nx = originX;
          ny += rowStep;
        }
        guard += 1;
      }
      // Clamp X into view; allow Y below the band when the visible area is full.
      const clamped = this._clampSpawnToViewport(nx, ny, w, h, { allowBelow: true });
      nx = clamped.x;
      ny = clamped.y;
    }

    const node = {
      id: nextId("n", this.diagram.nodes),
      type,
      label: label || type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      x: nx,
      y: ny,
      width: w,
      height: h,
      meta: {},
    };
    this.diagram.nodes.push(node);
    if (!opts.skipSelect) this.selectOnly(node.id);
    if (!opts.skipRender) this.render();
    if (!opts.skipNotify) this.onChange(this.getDiagram());
    // Auto-fit when a new node lands outside the visible canvas (same as Fit button).
    if (["pool", "lane"].includes(type) || this._isNodeOutsideViewport(node)) {
      this.scheduleFitToContent();
    }
    return node;
  }

  _isNodeOutsideViewport(node, pad = 12) {
    if (!node) return false;
    const view = this._viewportWorldRect();
    const x1 = Number(node.x) || 0;
    const y1 = Number(node.y) || 0;
    const x2 = x1 + (Number(node.width) || 0);
    const y2 = y1 + (Number(node.height) || 0);
    return x1 < view.left - pad || y1 < view.top - pad || x2 > view.right + pad || y2 > view.bottom + pad;
  }

  _viewportWorldRect() {
    const rect = this.viewport?.getBoundingClientRect?.();
    if (!rect || !rect.width) {
      return { left: 40, top: 40, right: 900, bottom: 600, width: 860, height: 560, cx: 470, cy: 320 };
    }
    const tl = this._screenToWorld(rect.left + 16, rect.top + 16);
    const br = this._screenToWorld(rect.right - 16, rect.bottom - 16);
    const left = Math.min(tl.x, br.x);
    const right = Math.max(tl.x, br.x);
    const top = Math.min(tl.y, br.y);
    const bottom = Math.max(tl.y, br.y);
    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
      cx: (left + right) / 2,
      cy: (top + bottom) / 2,
    };
  }

  _spawnOverlaps(x, y, w, h) {
    const pad = 8;
    return this.diagram.nodes.some((n) => {
      const nw = Number(n.width) || 80;
      const nh = Number(n.height) || 40;
      return !(
        x + w + pad <= n.x ||
        n.x + nw + pad <= x ||
        y + h + pad <= n.y ||
        n.y + nh + pad <= y
      );
    });
  }

  _clampSpawnToViewport(x, y, w, h, opts = {}) {
    const view = this._viewportWorldRect();
    // For oversized shapes, pin top-left to the visible origin (never negative drift).
    const maxX = w >= view.width - 32 ? view.left : Math.max(view.left, view.right - w);
    const maxY = h >= view.height - 32 ? view.top : Math.max(view.top, view.bottom - Math.min(h, view.height * 0.9));
    const cx = Math.round(Math.min(Math.max(x, view.left), maxX) / this.GRID) * this.GRID;
    let cy;
    if (opts.allowBelow && y > view.bottom - h - 16) {
      // Next free row below the visible band — do not pull back into occupied cells.
      cy = Math.round(Math.max(y, view.top) / this.GRID) * this.GRID;
    } else {
      cy = Math.round(Math.min(Math.max(y, view.top), maxY) / this.GRID) * this.GRID;
    }
    return { x: cx, y: cy };
  }

  addEdge(fromId, toId, type = "connector", label = "", opts = {}) {
    if (!fromId || !toId || fromId === toId) return null;
    if (!this.diagram.nodes.some((n) => n.id === fromId)) return null;
    if (!this.diagram.nodes.some((n) => n.id === toId)) return null;
    if (!opts.skipUndo) this._saveUndoPoint();
    const exists = this.diagram.edges.some(
      (e) => e.from === fromId && e.to === toId && e.type === type,
    );
    if (exists) return null;
    const edge = {
      id: nextId("e", this.diagram.edges),
      from: fromId,
      to: toId,
      label,
      type: type || "connector",
      meta: { ...(opts.meta || {}) },
    };
    // Sequence messages need an initial Y so they draw immediately
    if (
      this.diagram.diagram_type === "sequence" &&
      SEQUENCE_MESSAGE_TYPES.has(edge.type)
    ) {
      const prior = this.diagram.edges.filter((e) => SEQUENCE_MESSAGE_TYPES.has(e.type)).length;
      edge.meta.message_y = 88 + prior * 52;
    }
    this.diagram.edges.push(edge);
    if (!opts.skipSelect) this.selectOnly(edge.id);
    if (!opts.skipRender) this.render();
    if (!opts.skipNotify) this.onChange(this.getDiagram());
    return edge;
  }

  /**
   * One undo step: create a node off a source side and connect them.
   * @param {"top"|"right"|"bottom"|"left"} side
   */
  addNodeFromSide(sourceId, side, shapeType) {
    const source = this.diagram.nodes.find((n) => n.id === sourceId);
    if (!source || !shapeType || !QUICK_ADD_SIDES.includes(side)) return null;
    if (!this._isQuickAddEligible(source)) return null;

    const [w, h] = defaultNodeSize(shapeType);
    const gap = 150;
    let x;
    let y;
    if (side === "right") {
      x = source.x + (source.width || 0) + gap;
      y = source.y + (source.height || 0) / 2 - h / 2;
    } else if (side === "left") {
      x = source.x - gap - w;
      y = source.y + (source.height || 0) / 2 - h / 2;
    } else if (side === "top") {
      x = source.x + (source.width || 0) / 2 - w / 2;
      y = source.y - gap - h;
    } else {
      x = source.x + (source.width || 0) / 2 - w / 2;
      y = source.y + (source.height || 0) + gap;
    }

    let nx = Math.round(x / this.GRID) * this.GRID;
    let ny = Math.round(y / this.GRID) * this.GRID;
    const step = Math.round(gap / this.GRID) * this.GRID || this.GRID;
    let guard = 0;
    while (guard < 40 && this._spawnOverlaps(nx, ny, w, h)) {
      if (side === "right") nx += step;
      else if (side === "left") nx -= step;
      else if (side === "top") ny -= step;
      else ny += step;
      guard += 1;
    }

    const label = String(shapeType).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const edgeType = this.getDefaultEdgeType() || this.pendingEdgeType || "connector";
    const opposite = { top: "bottom", right: "left", bottom: "top", left: "right" };

    this._saveUndoPoint();
    this.closeQuickAddPicker();
    const node = this.addNode(shapeType, label, nx, ny, {
      exact: true,
      skipUndo: true,
      skipSelect: true,
      skipRender: true,
      skipNotify: true,
    });
    if (!node) return null;
    this.addEdge(source.id, node.id, edgeType, "", {
      skipUndo: true,
      skipSelect: true,
      skipRender: true,
      skipNotify: true,
      meta: { fromSide: side, toSide: opposite[side] },
    });
    this._lastQuickAddShape = shapeType;
    this.selectOnly(node.id);
    this.render();
    this.onChange(this.getDiagram());
    this.onQuickAddComplete(node);
    return node;
  }

  _isQuickAddEligible(node) {
    if (!node) return false;
    if (QUICK_ADD_SKIP_TYPES.has(node.type)) return false;
    if (this.diagram.diagram_type === "sequence") {
      return node.type === "actor" || node.type === "lifeline";
    }
    return true;
  }

  _quickAddSidesForNode(node) {
    if (!this._isQuickAddEligible(node)) return [];
    if (this.diagram.diagram_type === "sequence") return ["left", "right"];
    return QUICK_ADD_SIDES.slice();
  }

  _worldToViewport(wx, wy) {
    return {
      x: this.view.x + wx * this.view.scale,
      y: this.view.y + wy * this.view.scale,
    };
  }

  _clearQuickAddHideTimer() {
    if (this._quickAddHideTimer) {
      clearTimeout(this._quickAddHideTimer);
      this._quickAddHideTimer = 0;
    }
  }

  _scheduleHideQuickAdd() {
    this._clearQuickAddHideTimer();
    this._quickAddHideTimer = window.setTimeout(() => {
      this._quickAddHideTimer = 0;
      if (this._quickAddPicker) return;
      const selectedOnly =
        this.selectedIds.size === 1 && this.selectedIds.has(this._quickAddNodeId);
      if (selectedOnly) return;
      this._quickAddNodeId = null;
      this._renderQuickAddChrome();
    }, 200);
  }

  _setQuickAddNode(nodeId) {
    if (this._quickAddNodeId === nodeId) {
      this._clearQuickAddHideTimer();
      this._renderQuickAddChrome();
      return;
    }
    this._clearQuickAddHideTimer();
    if (this._quickAddPicker && this._quickAddPicker.nodeId !== nodeId) {
      this.closeQuickAddPicker();
    }
    this._quickAddNodeId = nodeId;
    this._renderQuickAddChrome();
  }

  hideQuickAddChrome({ keepPicker = false } = {}) {
    this._clearQuickAddHideTimer();
    if (!keepPicker) this.closeQuickAddPicker();
    this._quickAddNodeId = null;
    this._hoveredNodeId = null;
    this._renderQuickAddChrome();
  }

  closeQuickAddPicker() {
    if (this._quickAddPicker?.el) this._quickAddPicker.el.remove();
    this._quickAddPicker = null;
  }

  _canShowQuickAdd() {
    if (this.dragState || this.marqueeState || this.panState) return false;
    if (this.mode === "pan" || this.mode === "connect") return false;
    if (this.selectedIds.size > 1) return false;
    const editing = document.getElementById("canvasInlineEditor");
    if (editing && !editing.hidden) return false;
    return true;
  }

  _syncQuickAddFromPointer(clientX, clientY) {
    if (!this._canShowQuickAdd()) {
      if (!this._quickAddPicker) this.hideQuickAddChrome();
      return;
    }
    const topEl = document.elementFromPoint(clientX, clientY);
    if (
      (this.quickAddHost && (topEl === this.quickAddHost || this.quickAddHost.contains(topEl))) ||
      (this._quickAddPicker?.el && (topEl === this._quickAddPicker.el || this._quickAddPicker.el.contains(topEl)))
    ) {
      this._clearQuickAddHideTimer();
      return;
    }
    const el = document.elementFromPoint(clientX, clientY)?.closest?.("[data-id][data-kind='node']");
    const hitId = el?.getAttribute?.("data-id");
    const hitNode = hitId ? this.diagram.nodes.find((n) => n.id === hitId) : null;
    if (hitNode && this._isQuickAddEligible(hitNode)) {
      this._hoveredNodeId = hitNode.id;
      this._setQuickAddNode(hitNode.id);
      return;
    }
    this._hoveredNodeId = null;
    if (this.selectedIds.size === 1) {
      const onlyId = [...this.selectedIds][0];
      const node = this.diagram.nodes.find((n) => n.id === onlyId);
      if (node && this._isQuickAddEligible(node)) {
        this._setQuickAddNode(onlyId);
        return;
      }
    }
    if (this._quickAddNodeId) this._scheduleHideQuickAdd();
  }

  _renderQuickAddChrome() {
    if (!this.quickAddHost) return;
    if (!this._canShowQuickAdd() || !this._quickAddNodeId) {
      this.quickAddHost.innerHTML = "";
      this.quickAddHost.hidden = true;
      this.quickAddHost.setAttribute("aria-hidden", "true");
      return;
    }
    const node = this.diagram.nodes.find((n) => n.id === this._quickAddNodeId);
    const sides = this._quickAddSidesForNode(node);
    if (!node || !sides.length) {
      this.quickAddHost.innerHTML = "";
      this.quickAddHost.hidden = true;
      return;
    }

    const tl = this._worldToViewport(node.x, node.y);
    const br = this._worldToViewport(node.x + (node.width || 0), node.y + (node.height || 0));
    const cx = (tl.x + br.x) / 2;
    const cy = (tl.y + br.y) / 2;
    const offset = 30;
    const centers = {
      top: { x: cx, y: tl.y - offset },
      right: { x: br.x + offset, y: cy },
      bottom: { x: cx, y: br.y + offset },
      left: { x: tl.x - offset, y: cy },
    };

    this.quickAddHost.hidden = false;
    this.quickAddHost.setAttribute("aria-hidden", "false");
    this.quickAddHost.innerHTML = sides
      .map((side) => {
        const c = centers[side];
        return `<button type="button" class="quick-add-arrow" data-side="${side}" data-node-id="${node.id}" style="left:${Math.round(c.x)}px;top:${Math.round(c.y)}px" title="Add shape ${side}" aria-label="Add shape ${side}">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${QUICK_ADD_ARROW_SVG[side]}</svg>
        </button>`;
      })
      .join("");

    for (const btn of this.quickAddHost.querySelectorAll(".quick-add-arrow")) {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const side = btn.getAttribute("data-side");
        const id = btn.getAttribute("data-node-id");
        if (e.shiftKey && this._lastQuickAddShape) {
          this.addNodeFromSide(id, side, this._lastQuickAddShape);
          return;
        }
        this.openQuickAddPicker(id, side, btn);
      });
      btn.addEventListener("mouseenter", () => this._clearQuickAddHideTimer());
    }

    if (this._quickAddPicker) {
      this._positionQuickAddPicker();
    }
  }

  openQuickAddPicker(nodeId, side, anchorBtn) {
    const node = this.diagram.nodes.find((n) => n.id === nodeId);
    if (!node || !side) return;
    const items = (this.getToolboxNodeItems() || []).filter(
      (item) => item && item.kind === "node" && item.shape && !QUICK_ADD_SKIP_TYPES.has(item.shape),
    );
    if (!items.length) return;

    this.closeQuickAddPicker();
    this._quickAddNodeId = nodeId;
    this._clearQuickAddHideTimer();

    const picker = document.createElement("div");
    const cols = items.length > 8 ? (items.length > 12 ? 3 : 2) : 1;
    picker.className = `quick-add-picker cols-${cols}`;
    picker.setAttribute("role", "listbox");
    picker.tabIndex = -1;
    picker.innerHTML = items
      .map(
        (item, index) => `
      <button type="button" class="quick-add-shape" role="option" data-shape="${item.shape}" data-index="${index}" title="${String(item.label || item.shape).replace(/"/g, "&quot;")}">
        <span class="quick-add-shape-glyph" aria-hidden="true">${this.getShapeGlyphHtml(item)}</span>
      </button>`,
      )
      .join("");

    this.viewport.appendChild(picker);
    this._quickAddPicker = { el: picker, nodeId, side, items, focusIndex: 0, anchorBtn };
    this._positionQuickAddPicker();
    this._setQuickAddPickerFocus(0);

    picker.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    picker.addEventListener("click", (e) => {
      const btn = e.target.closest(".quick-add-shape");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      this.addNodeFromSide(nodeId, side, btn.getAttribute("data-shape"));
    });
    picker.focus({ preventScroll: true });
  }

  _positionQuickAddPicker() {
    const state = this._quickAddPicker;
    if (!state?.el) return;
    const node = this.diagram.nodes.find((n) => n.id === state.nodeId);
    if (!node) return;
    const tl = this._worldToViewport(node.x, node.y);
    const br = this._worldToViewport(node.x + (node.width || 0), node.y + (node.height || 0));
    const cx = (tl.x + br.x) / 2;
    const cy = (tl.y + br.y) / 2;
    const out = 80;
    let x = cx;
    let y = cy;
    if (state.side === "right") {
      x = br.x + out;
      y = cy;
    } else if (state.side === "left") {
      x = tl.x - out;
      y = cy;
    } else if (state.side === "top") {
      x = cx;
      y = tl.y - out;
    } else {
      x = cx;
      y = br.y + out;
    }
    state.el.style.left = `${Math.round(x)}px`;
    state.el.style.top = `${Math.round(y)}px`;
    state.el.dataset.side = state.side;
  }

  _setQuickAddPickerFocus(index) {
    const state = this._quickAddPicker;
    if (!state?.el) return;
    const buttons = [...state.el.querySelectorAll(".quick-add-shape")];
    if (!buttons.length) return;
    const next = ((index % buttons.length) + buttons.length) % buttons.length;
    state.focusIndex = next;
    buttons.forEach((btn, i) => btn.classList.toggle("is-focused", i === next));
  }

  _onDocumentMouseDownQuickAdd(e) {
    if (!this._quickAddPicker) return;
    if (this.quickAddHost?.contains(e.target)) return;
    if (this._quickAddPicker.el?.contains(e.target)) return;
    this.closeQuickAddPicker();
  }

  _distPointToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  _segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    const cross = (ox, oy, px, py, qx, qy) => (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
    const d1 = cross(cx, cy, dx, dy, ax, ay);
    const d2 = cross(cx, cy, dx, dy, bx, by);
    const d3 = cross(ax, ay, bx, by, cx, cy);
    const d4 = cross(ax, ay, bx, by, dx, dy);
    if ((d1 > 0 && d2 > 0) || (d1 < 0 && d2 < 0) || (d3 > 0 && d4 > 0) || (d3 < 0 && d4 < 0)) return false;
    if (d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0) {
      const overlap = (a, b, c, d) => Math.max(Math.min(a, b), Math.min(c, d)) <= Math.min(Math.max(a, b), Math.max(c, d));
      return overlap(ax, bx, cx, dx) && overlap(ay, by, cy, dy);
    }
    return true;
  }

  _distSegmentToRect(ax, ay, bx, by, rx, ry, rw, rh) {
    const inR = (x, y) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
    if (inR(ax, ay) || inR(bx, by)) return 0;
    const sides = [
      [rx, ry, rx + rw, ry],
      [rx + rw, ry, rx + rw, ry + rh],
      [rx + rw, ry + rh, rx, ry + rh],
      [rx, ry + rh, rx, ry],
    ];
    let best = Infinity;
    for (const [x1, y1, x2, y2] of sides) {
      if (this._segmentsIntersect(ax, ay, bx, by, x1, y1, x2, y2)) return 0;
      best = Math.min(
        best,
        this._distPointToSegment(ax, ay, x1, y1, x2, y2),
        this._distPointToSegment(bx, by, x1, y1, x2, y2),
        this._distPointToSegment(x1, y1, ax, ay, bx, by),
        this._distPointToSegment(x2, y2, ax, ay, bx, by),
      );
    }
    return best;
  }

  _computeEdgeRoute(edge) {
    const from = this.diagram.nodes.find((n) => n.id === edge.from);
    const to = this.diagram.nodes.find((n) => n.id === edge.to);
    if (!from || !to) return null;
    if (this.diagram.diagram_type === "sequence") {
      const isMsg =
        SEQUENCE_MESSAGE_TYPES.has(edge.type) ||
        (this._isSequenceParticipant(from) && this._isSequenceParticipant(to));
      if (isMsg) {
        const y = Number(edge.meta?.message_y);
        const msgY = Number.isFinite(y) ? y : this.SEQUENCE_START_Y || 88;
        return this._sequenceMessageRoute(from, to, msgY);
      }
    }
    const ends = this._edgePoints(from, to, edge);
    return this._routedEdgePath(from, to, edge, ends.x1, ends.y1, ends.x2, ends.y2);
  }

  _renderedEdgeRoute(edge) {
    if (!this.edgesLayer || !edge?.id) return null;
    const safe = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(edge.id) : edge.id;
    const g = this.edgesLayer.querySelector(`[data-kind="edge"][data-id="${safe}"]`);
    if (!g) return null;
    const line =
      g.querySelector("polyline:not(.edge-hit):not(.edge-glow)") ||
      g.querySelector("polyline.edge-hit") ||
      g.querySelector("polyline");
    const raw = line?.getAttribute("points") || "";
    const nums = raw.trim().split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n));
    if (nums.length < 4) return null;
    const route = [];
    for (let i = 0; i + 1 < nums.length; i += 2) route.push({ x: nums[i], y: nums[i + 1] });
    return route.length >= 2 ? route : null;
  }

  _edgeRouteForHit(edge) {
    return this._renderedEdgeRoute(edge) || this._computeEdgeRoute(edge);
  }

  _nodeContainsWorld(x, y) {
    const skip = new Set(["system_boundary", "pool", "lane", "package", "fragment"]);
    return this.diagram.nodes.some((n) => {
      if (skip.has(n.type)) return false;
      const w = Number(n.width) || 80;
      const h = Number(n.height) || 40;
      return x >= n.x && x <= n.x + w && y >= n.y && y <= n.y + h;
    });
  }

  _routeHitDistance(route, world, box, tol) {
    if (!route || route.length < 2) return Infinity;
    let best = Infinity;
    for (let i = 0; i < route.length - 1; i += 1) {
      const a = route[i];
      const b = route[i + 1];
      let d = this._distPointToSegment(world.x, world.y, a.x, a.y, b.x, b.y);
      if (box) {
        const boxDist = this._distSegmentToRect(a.x, a.y, b.x, b.y, box.x, box.y, box.width, box.height);
        d = Math.min(d, boxDist);
      }
      if (d < best) best = d;
      if (best <= tol) return best;
    }
    return best;
  }

  /**
   * Hit-test a drop against connectors. Uses the rendered polyline when present
   * so elbow/orthogonal routes match what the user sees. Pointer test plus
   * optional would-be node box. Does not add or mutate nodes.
   */
  hitTestEdgeAtScreen(clientX, clientY, tolerancePx = 16, opts = {}) {
    const world = this._screenToWorld(clientX, clientY);
    if (this._nodeContainsWorld(world.x, world.y)) return null;
    const scale = this.view.scale || 1;
    const tol = Math.max(8, Number(tolerancePx) || 16) / scale;
    const box = opts.box && Number(opts.box.width) > 0 && Number(opts.box.height) > 0 ? opts.box : null;
    let best = null;
    let bestDist = Infinity;
    for (const edge of this.diagram.edges) {
      const route = this._edgeRouteForHit(edge);
      const d = this._routeHitDistance(route, world, box, tol);
      if (d <= tol && d < bestDist) {
        bestDist = d;
        best = edge;
      }
    }
    return best;
  }

  clearDropTargetEdge() {
    this.setDropTargetEdge(null);
  }

  setDropTargetEdge(edgeId) {
    const nextIdValue = edgeId || null;
    if (this._dropTargetEdgeId === nextIdValue) {
      // Re-apply the class if a render wiped it but the target is unchanged.
      if (!nextIdValue || this.edgesLayer?.querySelector(".diagram-edge.is-drop-target")) return;
    }
    this._dropTargetEdgeId = nextIdValue;
    if (!this.edgesLayer) return;
    for (const el of this.edgesLayer.querySelectorAll(".diagram-edge.is-drop-target")) {
      el.classList.remove("is-drop-target");
    }
    if (!nextIdValue) return;
    const safe = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(nextIdValue) : nextIdValue;
    const g = this.edgesLayer.querySelector(`[data-kind="edge"][data-id="${safe}"]`);
    g?.classList.add("is-drop-target");
  }

  _cloneEdgeBetween(edge, fromId, toId, label) {
    return {
      id: nextId("e", this.diagram.edges),
      from: fromId,
      to: toId,
      label: label || "",
      type: edge.type || "connector",
      meta: JSON.parse(JSON.stringify(edge.meta || {})),
    };
  }

  _flowAxis(from, to) {
    const dx = to.x + to.width / 2 - (from.x + from.width / 2);
    const dy = to.y + to.height / 2 - (from.y + from.height / 2);
    if (Math.abs(dx) >= Math.abs(dy)) return { axis: "x", dir: dx >= 0 ? 1 : -1 };
    return { axis: "y", dir: dy >= 0 ? 1 : -1 };
  }

  _walkEdgeIds(startId, excludeIds, towardTo) {
    const exclude = new Set(excludeIds || []);
    const adj = new Map();
    for (const e of this.diagram.edges) {
      const a = towardTo ? e.from : e.to;
      const b = towardTo ? e.to : e.from;
      if (!adj.has(a)) adj.set(a, []);
      adj.get(a).push(b);
    }
    const seen = new Set();
    const stack = [startId];
    while (stack.length) {
      const id = stack.pop();
      if (!id || seen.has(id) || exclude.has(id)) continue;
      seen.add(id);
      for (const nxt of adj.get(id) || []) stack.push(nxt);
    }
    return seen;
  }

  _downstreamIds(startId, excludeIds) {
    return this._walkEdgeIds(startId, excludeIds, true);
  }

  _upstreamIds(startId, excludeIds) {
    return this._walkEdgeIds(startId, excludeIds, false);
  }

  _shiftAlongAxis(ids, axis, delta) {
    if (!delta) return;
    for (const n of this.diagram.nodes) {
      if (!ids.has(n.id)) continue;
      if (axis === "x") n.x += delta;
      else n.y += delta;
    }
  }

  _spaceNodesForInsert(from, to, node) {
    if (!from || !to || !node || from.id === to.id) {
      return;
    }
    const gap = Math.max((this.GRID || 20) * 2, 40);
    const grid = this.GRID || 20;
    const { axis, dir } = this._flowAxis(from, to);
    const start = (n) => (axis === "x" ? n.x : n.y);
    const size = (n) => (axis === "x" ? Number(n.width) || 80 : Number(n.height) || 40);
    const end = (n) => start(n) + size(n);
    const center = (n) => start(n) + size(n) / 2;
    const crossStart = (n) => (axis === "x" ? n.y : n.x);
    const crossSize = (n) => (axis === "x" ? Number(n.height) || 40 : Number(n.width) || 80);

    const needed = gap + size(node) + gap;
    const current = dir > 0 ? start(to) - end(from) : start(from) - end(to);
    let deficit = Math.max(0, needed - current);
    let half = deficit / 2;
    let back = Math.round(half / grid) * grid;
    let forward = Math.round((deficit - back) / grid) * grid;
    while (back + forward < deficit) {
      if (back <= forward) back += grid;
      else forward += grid;
    }

    const upIds = this._upstreamIds(from.id, [to.id, node.id]);
    const downIds = this._downstreamIds(to.id, [from.id, node.id]);
    // Apply the from/to shifts even if the walk missed them.
    upIds.add(from.id);
    downIds.add(to.id);
    upIds.delete(node.id);
    downIds.delete(node.id);
    // If a node is in both sets (a cycle), leave it unmoved so halves don't fight.
    for (const id of [...upIds]) {
      if (downIds.has(id) && id !== from.id && id !== to.id) {
        upIds.delete(id);
        downIds.delete(id);
      }
    }

    this._shiftAlongAxis(upIds, axis, -dir * back);
    this._shiftAlongAxis(downIds, axis, dir * forward);

    const mid = (center(from) + center(to)) / 2;
    const snappedMid = Math.round((mid - size(node) / 2) / grid) * grid;
    if (axis === "x") node.x = snappedMid;
    else node.y = snappedMid;

    const crossMid = (crossStart(from) + crossSize(from) / 2 + crossStart(to) + crossSize(to) / 2) / 2;
    const snappedCross = Math.round((crossMid - crossSize(node) / 2) / grid) * grid;
    if (axis === "x") node.y = snappedCross;
    else node.x = snappedCross;
  }

  insertNodeOnEdge(edgeId, type, x, y, opts = {}) {
    const edge = this.diagram.edges.find((e) => e.id === edgeId);
    if (!edge || !type) return null;
    const from = this.diagram.nodes.find((n) => n.id === edge.from);
    const to = this.diagram.nodes.find((n) => n.id === edge.to);
    if (!from || !to) return null;

    this._saveUndoPoint();
    this._dropTargetEdgeId = null;

    let [w, h] = defaultNodeSize(type);
    if (Number(opts.width) > 0) w = Number(opts.width);
    if (Number(opts.height) > 0) h = Number(opts.height);
    const nx = Math.round((Number.isFinite(x) ? x : from.x) / this.GRID) * this.GRID;
    const ny = Math.round((Number.isFinite(y) ? y : from.y) / this.GRID) * this.GRID;
    const label =
      opts.label || type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const node = {
      id: nextId("n", this.diagram.nodes),
      type,
      label,
      x: nx,
      y: ny,
      width: w,
      height: h,
      meta: {},
    };
    this.diagram.nodes.push(node);
    this._spaceNodesForInsert(from, to, node);

    this.diagram.edges = this.diagram.edges.filter((e) => e.id !== edge.id);
    this.diagram.edges.push(this._cloneEdgeBetween(edge, from.id, node.id, edge.label || ""));
    this.diagram.edges.push(this._cloneEdgeBetween(edge, node.id, to.id, ""));

    this.selectOnly(node.id);
    this.render();
    this.onChange(this.getDiagram());
    return node;
  }

  /** Resolve click target — use attributes (SVG dataset is unreliable in some engines). */
  _hitFromEvent(e) {
    const el = e.target?.closest?.("[data-id]");
    if (!el) return null;
    const id = el.getAttribute("data-id");
    if (!id) return null;
    let kind = el.getAttribute("data-kind") || "";
    if (!kind) {
      if (this.diagram.nodes.some((n) => n.id === id)) kind = "node";
      else if (this.diagram.edges.some((ed) => ed.id === id)) kind = "edge";
    }
    return { el, id, kind };
  }

  renameItem(id, label) {
    this._saveUndoPoint();
    const node = this.diagram.nodes.find((n) => n.id === id);
    if (node) {
      node.label = label;
    } else {
      const edge = this.diagram.edges.find((e) => e.id === id);
      if (edge) edge.label = label;
    }
    this.render();
    this.onChange(this.getDiagram());
    this.onSelectionChange(this.getSelection());
  }

  worldToScreen(wx, wy) {
    const rect = this.viewport.getBoundingClientRect();
    return {
      x: rect.left + this.view.x + wx * this.view.scale,
      y: rect.top + this.view.y + wy * this.view.scale,
    };
  }

  getItemById(id) {
    const node = this.diagram.nodes.find((n) => n.id === id);
    if (node) return { kind: "node", item: node };
    const edge = this.diagram.edges.find((e) => e.id === id);
    if (edge) return { kind: "edge", item: edge };
    return null;
  }

  deleteSelection() {
    if (!this.selectedIds.size) return;
    this._saveUndoPoint();
    const nodeIds = new Set(
      this.diagram.nodes.filter((n) => this.selectedIds.has(n.id)).map((n) => n.id),
    );
    if (nodeIds.size) {
      this.diagram.edges = this.diagram.edges.filter(
        (e) => !nodeIds.has(e.from) && !nodeIds.has(e.to) && !this.selectedIds.has(e.id),
      );
      this.diagram.nodes = this.diagram.nodes.filter((n) => !nodeIds.has(n.id));
    } else {
      this.diagram.edges = this.diagram.edges.filter((e) => !this.selectedIds.has(e.id));
    }
    this.selectedIds.clear();
    this._pruneDrilldowns();
    this.render();
    this.onChange(this.getDiagram());
    this.onSelectionChange(this.getSelection());
  }

  updateSelectedLabel(label) {
    for (const node of this.diagram.nodes) {
      if (this.selectedIds.has(node.id)) node.label = label;
    }
    for (const edge of this.diagram.edges) {
      if (this.selectedIds.has(edge.id)) edge.label = label;
    }
    this.render();
    this.onChange(this.getDiagram());
  }

  selectOnly(id) {
    this.selectedIds.clear();
    if (id) this.selectedIds.add(id);
    this.onSelectionChange(this.getSelection());
    this.render();
  }

  clearSelection() {
    this.selectedIds.clear();
    this.hideQuickAddChrome();
    this.onSelectionChange(this.getSelection());
    this.render();
  }

  zoomBy(delta, clientX, clientY) {
    const rect = this.viewport.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const prevScale = this.view.scale;
    const nextScale = Math.min(this.MAX_ZOOM, Math.max(this.MIN_ZOOM, prevScale * (delta > 0 ? 1.1 : 0.9)));
    const wx = (px - this.view.x) / prevScale;
    const wy = (py - this.view.y) / prevScale;
    this.view.scale = nextScale;
    this.view.x = px - wx * nextScale;
    this.view.y = py - wy * nextScale;
    this._applyViewTransform();
  }

  resetView() {
    this.view = { x: 40, y: 40, scale: 1 };
    this._applyViewTransform();
  }

  fitToContent() {
    if (!this.diagram.nodes.length) {
      this.resetView();
      return;
    }
    const bounds = this._contentBounds();
    const rect = this.viewport.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;

    const pad = 56;
    const scaleX = (rect.width - pad * 2) / Math.max(bounds.width, 1);
    const scaleY = (rect.height - pad * 2) / Math.max(bounds.height, 1);
    // 2.7.9: flowcharts may fit below MIN_ZOOM (fit-only floor) so Start/End are never clipped.
    const minFit = this.diagram.diagram_type === "flowchart" ? Math.min(this.MIN_ZOOM, 0.1) : this.MIN_ZOOM;
    this.view.scale = Math.min(this.MAX_ZOOM, Math.max(minFit, Math.min(scaleX, scaleY)));
    this.view.x = (rect.width - bounds.width * this.view.scale) / 2 - bounds.x * this.view.scale;
    this.view.y = (rect.height - bounds.height * this.view.scale) / 2 - bounds.y * this.view.scale;
    this._applyViewTransform();
  }

  /** Defer fit until layout and overlays have settled (e.g. after AI generation). */
  scheduleFitToContent() {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => this.fitToContent());
    });
  }

  exportSvg() {
    // 2.7.9: self-contained SVG — inlined styles + sans-serif font so it reads outside the app.
    const prevSel = this.selectedIds;
    if (prevSel?.size) {
      this.selectedIds = new Set();
      this.render();
    }
    const clone = this.svg.cloneNode(true);
    if (prevSel?.size) {
      this.selectedIds = prevSel;
      this.render();
    }
    clone.removeAttribute("style");
    clone.removeAttribute("class");
    const world = clone.querySelector(".diagram-world");
    world?.removeAttribute("transform");
    const bounds = this._contentBounds();
    const pad = 40;
    const vx = bounds.x - pad;
    const vy = bounds.y - pad;
    const vw = bounds.width + pad * 2;
    const vh = bounds.height + pad * 2;
    clone.setAttribute("viewBox", `${vx} ${vy} ${vw} ${vh}`);
    clone.setAttribute("width", String(Math.ceil(vw)));
    clone.setAttribute("height", String(Math.ceil(vh)));
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("font-family", "Inter, Arial, Helvetica, sans-serif");
    clone.querySelector(".layer-grid")?.remove();
    clone.querySelector(".layer-overlay")?.replaceChildren();
    clone.querySelectorAll(".edge-hit, .edge-glow").forEach((el) => el.remove());
    const isFc = this.diagram.diagram_type === "flowchart";
    const nodeFont = isFc ? this._fcNodeFont() : this.BASE_FONT;
    const edgeFont = isFc ? this._fcEdgeFont() : this.BASE_FONT;
    const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
    style.textContent = [
      "svg{background:#ffffff}",
      "text{font-family:Inter,Arial,Helvetica,sans-serif;fill:#0f172a}",
      `.node-label{font-size:${nodeFont}px;fill:#0f172a}`,
      `.edge-label{font-size:${edgeFont}px;fill:#0f172a;font-weight:600}`,
      ".boundary-label,.lane-label{font-size:12px;font-weight:600;fill:#475569}",
      "polyline{fill:none}",
    ].join("\n");
    clone.insertBefore(style, clone.firstChild);
    const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    bg.setAttribute("x", String(vx));
    bg.setAttribute("y", String(vy));
    bg.setAttribute("width", String(vw));
    bg.setAttribute("height", String(vh));
    bg.setAttribute("fill", "#ffffff");
    const firstLayer = clone.querySelector(".diagram-world");
    if (firstLayer) firstLayer.insertBefore(bg, firstLayer.firstChild);
    // Inline font sizes on every label so viewers that ignore <style> still render them.
    clone.querySelectorAll("text").forEach((t) => {
      if (!t.getAttribute("font-family")) t.setAttribute("font-family", "Inter, Arial, Helvetica, sans-serif");
      if (!t.getAttribute("fill")) t.setAttribute("fill", "#0f172a");
      if (!t.getAttribute("font-size") && !/font-size/.test(t.getAttribute("style") || "")) {
        const cls = t.getAttribute("class") || "";
        t.setAttribute("font-size", String(cls.includes("edge-label") ? edgeFont : cls.includes("lane-label") || cls.includes("boundary-label") ? 12 : nodeFont));
      }
    });
    return new XMLSerializer().serializeToString(clone);
  }

  /** 2.7.9: PNG export at `scale`× (default 2×) of the tightly cropped SVG. */
  exportPngBlob(scale = 2) {
    const svgText = this.exportSvg();
    const m = svgText.match(/<svg[^>]*\swidth="(\d+)"[^>]*\sheight="(\d+)"/);
    const w = m ? Number(m[1]) : 1200;
    const h = m ? Number(m[2]) : 800;
    const maxSide = 16000;
    const s = Math.max(0.5, Math.min(scale, maxSide / Math.max(w, h)));
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml;charset=utf-8" }));
      img.onload = () => {
        try {
          const c = document.createElement("canvas");
          c.width = Math.ceil(w * s);
          c.height = Math.ceil(h * s);
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG export failed"))), "image/png");
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("PNG export failed"));
      };
      img.src = url;
    });
  }

  _contentBounds() {
    if (!this.diagram.nodes.length) return { x: 0, y: 0, width: 800, height: 600 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const margin = 24;
    for (const n of this.diagram.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height);
    }
    if (this.diagram.diagram_type === "flowchart" && this._routeBounds) {
      // Back-edge gutters and edge labels live outside the node box.
      minX = Math.min(minX, this._routeBounds.minX - 8);
      minY = Math.min(minY, this._routeBounds.minY - 8);
      maxX = Math.max(maxX, this._routeBounds.maxX + 8);
      maxY = Math.max(maxY, this._routeBounds.maxY + 8);
    }
    return {
      x: minX - margin,
      y: minY - margin,
      width: maxX - minX + margin * 2,
      height: maxY - minY + margin * 2,
    };
  }

  _applyViewTransform() {
    this.worldLayer.setAttribute(
      "transform",
      `translate(${this.view.x} ${this.view.y}) scale(${this.view.scale})`,
    );
    this._renderQuickAddChrome();
  }

  _screenToWorld(clientX, clientY) {
    const rect = this.viewport.getBoundingClientRect();
    const x = (clientX - rect.left - this.view.x) / this.view.scale;
    const y = (clientY - rect.top - this.view.y) / this.view.scale;
    return { x, y };
  }

  _onContextMenu(e) {
    const hit = this._hitFromEvent(e);
    if (!hit) return;
    e.preventDefault();
    if (!this.selectedIds.has(hit.id)) this.selectOnly(hit.id);
    this.onContextMenu({
      id: hit.id,
      kind: hit.kind,
      clientX: e.clientX,
      clientY: e.clientY,
    });
  }

  _onDoubleClick(e) {
    const hit = this._hitFromEvent(e);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    this.selectOnly(hit.id);
    this.onRequestRename({ id: hit.id, kind: hit.kind });
  }

  _onWheel(e) {
    e.preventDefault();
    // Industry standard: scroll pans; Ctrl/Cmd+scroll zooms (Figma / Miro / Lucid).
    if (e.ctrlKey || e.metaKey) {
      this.zoomBy(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY);
      return;
    }
    let dx = e.deltaX;
    let dy = e.deltaY;
    // Shift+wheel → horizontal pan (common mouse shortcut when deltaX is 0)
    if (e.shiftKey && Math.abs(dx) < 0.01) {
      dx = dy;
      dy = 0;
    }
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    } else if (e.deltaMode === 2) {
      dx *= this.viewport.clientWidth;
      dy *= this.viewport.clientHeight;
    }
    this.view.x -= dx;
    this.view.y -= dy;
    this._applyViewTransform();
  }

  _onMouseDown(e) {
    if (this._isPanGesture(e)) {
      this.closeQuickAddPicker();
      this.hideQuickAddChrome();
      this.panState = { startX: e.clientX, startY: e.clientY, viewX: this.view.x, viewY: this.view.y };
      this._syncPanChrome();
      e.preventDefault();
      return;
    }

    const hit = this._hitFromEvent(e);
    if (!hit) {
      if (this.mode === "connect") {
        this.connectFrom = null;
        this.render();
        return;
      }
      if (this.mode === "select") {
        const world = this._screenToWorld(e.clientX, e.clientY);
        const additive = e.shiftKey || e.ctrlKey || e.metaKey;
        if (!additive) this.clearSelection();
        this.marqueeState = {
          startX: world.x,
          startY: world.y,
          currentX: world.x,
          currentY: world.y,
          additive,
          moved: false,
        };
        e.preventDefault();
      }
      return;
    }

    const { id, kind } = hit;
    const world = this._screenToWorld(e.clientX, e.clientY);

    if (this.mode === "connect") {
      e.preventDefault();
      e.stopPropagation();
      if (kind === "node") {
        if (!this.connectFrom) {
          this.connectFrom = id;
          this.selectOnly(id);
          this.render();
        } else if (this.connectFrom !== id) {
          const created = this.addEdge(this.connectFrom, id, this.pendingEdgeType || "connector");
          this.connectFrom = null;
          if (!created) this.render();
        }
      }
      return;
    }

    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!multi) {
      if (!this.selectedIds.has(id)) this.selectOnly(id);
      else this.onSelectionChange(this.getSelection());
    } else {
      if (this.selectedIds.has(id)) this.selectedIds.delete(id);
      else this.selectedIds.add(id);
      this.onSelectionChange(this.getSelection());
      this.render();
    }

    if (kind === "node") {
      const node = this.diagram.nodes.find((n) => n.id === id);
      if (node) {
        e.preventDefault();
        this._saveUndoPoint();
        const selected = this.diagram.nodes.filter((n) => this.selectedIds.has(n.id));
        this.dragState = {
          id,
          startWorldX: world.x,
          startWorldY: world.y,
          moved: false,
          startPositions: selected.map((n) => ({ id: n.id, x: n.x, y: n.y })),
        };
      }
    }
  }

  _onMouseMove(e) {
    if (this.panState) {
      this.view.x = this.panState.viewX + (e.clientX - this.panState.startX);
      this.view.y = this.panState.viewY + (e.clientY - this.panState.startY);
      this._applyViewTransform();
      return;
    }

    if (this.marqueeState) {
      const world = this._screenToWorld(e.clientX, e.clientY);
      const dx = world.x - this.marqueeState.startX;
      const dy = world.y - this.marqueeState.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.marqueeState.moved = true;
      this.marqueeState.currentX = world.x;
      this.marqueeState.currentY = world.y;
      this.render();
      return;
    }

    if (!this.dragState) {
      this._syncQuickAddFromPointer(e.clientX, e.clientY);
      return;
    }
    this.hideQuickAddChrome();
    const world = this._screenToWorld(e.clientX, e.clientY);
    const rawDx = world.x - this.dragState.startWorldX;
    const rawDy = world.y - this.dragState.startWorldY;
    const dx = Math.round(rawDx / this.GRID) * this.GRID;
    const dy = Math.round(rawDy / this.GRID) * this.GRID;
    if (dx === 0 && dy === 0 && !this.dragState.moved) return;

    this.dragState.moved = true;
    for (const pos of this.dragState.startPositions) {
      const n = this.diagram.nodes.find((item) => item.id === pos.id);
      if (n) {
        n.x = pos.x + dx;
        n.y = pos.y + dy;
      }
    }
    this.render();
  }

  _finishMarquee() {
    if (!this.marqueeState) return;
    const m = this.marqueeState;
    this.marqueeState = null;
    if (!m.moved) {
      this.render();
      return;
    }
    const x1 = Math.min(m.startX, m.currentX);
    const y1 = Math.min(m.startY, m.currentY);
    const x2 = Math.max(m.startX, m.currentX);
    const y2 = Math.max(m.startY, m.currentY);
    if (!m.additive) this.selectedIds.clear();
    for (const node of this.diagram.nodes) {
      const nx1 = node.x;
      const ny1 = node.y;
      const nx2 = node.x + (node.width || 0);
      const ny2 = node.y + (node.height || 0);
      if (nx1 < x2 && nx2 > x1 && ny1 < y2 && ny2 > y1) this.selectedIds.add(node.id);
    }
    for (const edge of this.diagram.edges) {
      const from = this.diagram.nodes.find((n) => n.id === edge.from);
      const to = this.diagram.nodes.find((n) => n.id === edge.to);
      if (!from || !to) continue;
      const mx = (from.x + from.width / 2 + to.x + to.width / 2) / 2;
      const my = (from.y + from.height / 2 + to.y + to.height / 2) / 2;
      if (mx >= x1 && mx <= x2 && my >= y1 && my <= y2) this.selectedIds.add(edge.id);
    }
    this.onSelectionChange(this.getSelection());
    this.render();
  }

  _onMouseUp(e) {
    if (this.marqueeState) this._finishMarquee();
    if (this.dragState) {
      const moved = this.dragState.moved;
      this.dragState = null;
      if (moved) this.onChange(this.getDiagram());
      else this.render();
    }
    // Drag-to-connect: release on a different node to create the edge
    if (this.mode === "connect" && this.connectFrom && e) {
      const hit = this._hitFromEvent(e);
      if (hit?.kind === "node" && hit.id !== this.connectFrom) {
        this.addEdge(this.connectFrom, hit.id, this.pendingEdgeType || "connector");
        this.connectFrom = null;
      }
    }
    if (this.panState) {
      this.panState = null;
      this._syncPanChrome();
    }
    if (e) this._syncQuickAddFromPointer(e.clientX, e.clientY);
  }

  _onKeyDown(e) {
    const t = e.target;
    if (
      t &&
      (t.matches?.("input, textarea, select, [contenteditable=true]") ||
        t.closest?.("textarea, input, select, [contenteditable=true], .req-chat-compose"))
    ) {
      return;
    }
    if (this._quickAddPicker) {
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeQuickAddPicker();
        this._renderQuickAddChrome();
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        this._setQuickAddPickerFocus(this._quickAddPicker.focusIndex + 1);
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        this._setQuickAddPickerFocus(this._quickAddPicker.focusIndex - 1);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const item = this._quickAddPicker.items[this._quickAddPicker.focusIndex];
        if (item) this.addNodeFromSide(this._quickAddPicker.nodeId, this._quickAddPicker.side, item.shape);
        return;
      }
    }
    if (e.code === "Space" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      this.closeQuickAddPicker();
      this.hideQuickAddChrome();
      this._spacePanActive = true;
      this._syncPanChrome();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
      e.preventDefault();
      if (this.undo()) return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      this.deleteSelection();
    }
    if (e.key === "Escape") {
      this.connectFrom = null;
      this.closeQuickAddPicker();
      this._endSpacePan();
      this.setMode("select");
    }
  }

  _onKeyUp(e) {
    if (e.code === "Space") this._endSpacePan();
  }

  render() {
    this._ensureSequenceMessageLayout();
    this._drawGrid();
    // Per-type render entry points isolate routing/label/shape rules (behavior identical for now).
    const renderFn = this._renderFnForType(this.diagram.diagram_type);
    renderFn.call(this);
    this._drawMarquee();
    this._applyViewTransform();
    this._renderQuickAddChrome();
  }

  _renderFnForType(type) {
    switch (type) {
      case "flowchart":
        return this._renderFlowchart;
      case "use_case":
        return this._renderUseCase;
      case "erd":
        return this._renderERD;
      case "swim_lane":
        return this._renderSwimLane;
      case "sequence":
        return this._renderSequence;
      case "class_diagram":
        return this._renderClass;
      case "network":
        return this._renderNetwork;
      case "architecture":
        return this._renderArchitecture;
      default:
        return this._renderFlowchart;
    }
  }

  _renderFlowchart() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderUseCase() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderERD() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderSwimLane() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderSequence() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderClass() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderNetwork() {
    this._drawEdges();
    this._drawNodes();
  }

  _renderArchitecture() {
    this._drawEdges();
    this._drawNodes();
  }

  _drawMarquee() {
    const existing = this.overlayLayer.querySelector(".marquee-rect");
    if (existing) existing.remove();
    if (!this.marqueeState?.moved) return;
    const m = this.marqueeState;
    const x = Math.min(m.startX, m.currentX);
    const y = Math.min(m.startY, m.currentY);
    const w = Math.abs(m.currentX - m.startX);
    const h = Math.abs(m.currentY - m.startY);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("class", "marquee-rect");
    rect.setAttribute("x", String(x));
    rect.setAttribute("y", String(y));
    rect.setAttribute("width", String(w));
    rect.setAttribute("height", String(h));
    rect.setAttribute("pointer-events", "none");
    this.overlayLayer.appendChild(rect);
  }

  _ddClass(id) {
    return this.highlightIds?.has(id) ? " is-dd-highlight" : "";
  }

  _isSequenceParticipant(node) {
    return node && ["lifeline", "object", "actor", "activation"].includes(node.type);
  }

  _ensureSequenceMessageLayout() {
    if (this.diagram.diagram_type !== "sequence") return;
    const startY = this.SEQUENCE_START_Y;
    const step = this.SEQUENCE_STEP;
    let index = 0;
    let maxY = startY;

    // Always re-stack: never trust a shared/collapsed message_y from the model
    // (lifeline vertical centers are ~370 and look like "all edges at one y").
    for (const edge of this.diagram.edges) {
      const from = this.diagram.nodes.find((n) => n.id === edge.from);
      const to = this.diagram.nodes.find((n) => n.id === edge.to);
      if (!from || !to) continue;

      const typedMessage = SEQUENCE_MESSAGE_TYPES.has(edge.type);
      const betweenParticipants =
        this._isSequenceParticipant(from) && this._isSequenceParticipant(to);
      if (!typedMessage && !betweenParticipants) continue;

      if (!SEQUENCE_MESSAGE_TYPES.has(edge.type)) {
        edge.type = "message";
      }

      const y = startY + index * step;
      edge.meta = { ...(edge.meta || {}), message_y: y };
      index += 1;
      maxY = Math.max(maxY, y + 24);
    }

    const minHeight = maxY + this.LIFELINE_PADDING;
    for (const node of this.diagram.nodes) {
      if (["lifeline", "object", "actor"].includes(node.type) && node.height < minHeight) {
        node.height = minHeight;
      }
    }
  }

  _drawGrid() {
    this.gridLayer.innerHTML = "";
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", "-2000");
    rect.setAttribute("y", "-2000");
    rect.setAttribute("width", "6000");
    rect.setAttribute("height", "6000");
    rect.setAttribute("fill", "url(#grid)");
    this.gridLayer.appendChild(rect);
  }

  _drawEdges() {
    this.edgesLayer.innerHTML = "";
    this._fc = null;
    this._routeBounds = null;
    if (this.diagram.diagram_type === "flowchart") {
      // Size nodes for their labels BEFORE routing so edges attach to the final borders.
      for (const n of this.diagram.nodes) this._maybeGrowNodeForLabel(n);
    }
    let sequenceIndex = 0;
    const startY = this.SEQUENCE_START_Y || 88;
    const stepY = this.SEQUENCE_STEP || 52;
    for (const edge of this.diagram.edges) {
      const from = this.diagram.nodes.find((n) => n.id === edge.from);
      const to = this.diagram.nodes.find((n) => n.id === edge.to);
      if (!from || !to) continue;

      const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      g.setAttribute("data-id", edge.id);
      g.setAttribute("data-kind", "edge");
      g.setAttribute(
        "class",
        `diagram-edge${this.selectedIds.has(edge.id) ? " is-selected" : ""}${this._ddClass(edge.id)}`,
      );
      if (this.highlightIds?.has(edge.id) && this.highlightColor) {
        g.style.setProperty("--dd-color", this.highlightColor);
      }

      let route;
      if (this.diagram.diagram_type === "sequence") {
        const isMsg =
          SEQUENCE_MESSAGE_TYPES.has(edge.type) ||
          (this._isSequenceParticipant(from) && this._isSequenceParticipant(to));
        if (isMsg) {
          const y = Number(edge.meta?.message_y);
          const msgY = Number.isFinite(y) ? y : startY + sequenceIndex * stepY;
          sequenceIndex += 1;
          edge.meta = { ...(edge.meta || {}), message_y: msgY };
          route = this._sequenceMessageRoute(from, to, msgY);
        }
      }
      if (!route) {
        const ends = this._edgePoints(from, to, edge);
        route = this._routedEdgePath(from, to, edge, ends.x1, ends.y1, ends.x2, ends.y2);
      }
      const isSelected = this.selectedIds.has(edge.id);
      const ptsAttr = route.map((p) => `${p.x},${p.y}`).join(" ");

      const hitLine = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
      hitLine.setAttribute("points", ptsAttr);
      hitLine.setAttribute("fill", "none");
      hitLine.setAttribute("stroke", "transparent");
      hitLine.setAttribute("stroke-width", "18");
      hitLine.setAttribute("class", "edge-hit");
      g.appendChild(hitLine);

      if (isSelected) {
        const glow = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
        glow.setAttribute("points", ptsAttr);
        glow.setAttribute("fill", "none");
        glow.setAttribute("class", "edge-glow");
        glow.setAttribute("stroke", "rgba(37, 99, 235, 0.35)");
        glow.setAttribute("stroke-width", "10");
        glow.setAttribute("stroke-linecap", "round");
        glow.setAttribute("stroke-linejoin", "round");
        g.appendChild(glow);
      }

      const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
      line.setAttribute("points", ptsAttr);
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", "#1e293b");
      line.setAttribute("stroke-width", "2.5");
      line.setAttribute("stroke-linejoin", "round");
      this._applyEdgeMarkers(line, edge);

      if (
        edge.type === "include" ||
        edge.type === "extend" ||
        edge.type === "dependency" ||
        edge.type === "realization" ||
        edge.type === "async_message" ||
        edge.type === "wireless" ||
        edge.type === "return_message" ||
        edge.type === "message_flow"
      ) {
        line.setAttribute("stroke-dasharray", "6 4");
      }

      g.appendChild(line);

      if (this.diagram.diagram_type === "flowchart") {
        const rb = this._routeBounds || { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
        for (const p of route) {
          rb.minX = Math.min(rb.minX, p.x);
          rb.minY = Math.min(rb.minY, p.y);
          rb.maxX = Math.max(rb.maxX, p.x);
          rb.maxY = Math.max(rb.maxY, p.y);
        }
        this._routeBounds = rb;
      }

      const labelText = this._dedupeEdgeLabel(edge.label);
      if (labelText) {
        const isFc = this.diagram.diagram_type === "flowchart";
        const anchor = isFc ? this._fcLabelAnchor(route, from, to, edge) : this._labelAnchor(route, from, to);
        const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
        text.setAttribute("x", anchor.x);
        text.setAttribute("y", anchor.y);
        text.setAttribute("text-anchor", anchor.anchor || "middle");
        text.setAttribute("class", "edge-label");
        if (isFc) {
          text.setAttribute("style", `font-size:${this._fcEdgeFont()}px;font-weight:600`);
          text.setAttribute("paint-order", "stroke");
          text.setAttribute("stroke", "#ffffff");
          text.setAttribute("stroke-width", "4");
          text.setAttribute("stroke-linejoin", "round");
        }
        text.textContent = labelText;
        g.appendChild(text);
      }

      this.edgesLayer.appendChild(g);
    }
  }

  _dedupeEdgeLabel(label) {
    if (!label) return "";
    const parts = String(label)
      .split(/\s*\/\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    const uniq = [];
    for (const p of parts) {
      if (!uniq.some((u) => u.toLowerCase() === p.toLowerCase())) uniq.push(p);
    }
    return uniq.join(" / ");
  }

  _fcEdgeFont() {
    return Math.max(12, Number(this.BASE_FONT) || 0);
  }

  _fcNodeFont() {
    return Math.max(13, Number(this.BASE_FONT) || 0);
  }

  /** Flowchart: prefer precomputed per-branch anchors; else sit by the decision exit. */
  _fcLabelAnchor(route, from, to, edge) {
    const pre = edge?.id && this._fc?.labelAnchors?.get(edge.id);
    if (pre) return pre;
    const pts = route?.length > 1 ? route : null;
    if (!pts || !["decision", "gateway_xor"].includes(from?.type)) {
      const a = this._labelAnchor(route, from, to);
      return { ...a, anchor: "middle" };
    }
    const a = pts[0];
    const b = pts[1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const dir = dx >= 0 ? 1 : -1;
      return { x: a.x + dir * 8, y: a.y - 7, anchor: dir > 0 ? "start" : "end" };
    }
    const dir = dy >= 0 ? 1 : -1;
    return { x: a.x + 7, y: a.y + dir * 18 + (dir > 0 ? 0 : 4), anchor: "start" };
  }

  /** Per-branch label spots: unique first segment + index offset, then nudge collisions. */
  _fcBuildLabelAnchors(fwd, byId) {
    if (!this._fc) return;
    const anchors = new Map();
    const byFrom = new Map();
    for (const { e } of fwd) {
      const route = this._fc.routes.get(e.id);
      if (!route || !e.label) continue;
      if (!byFrom.has(e.from)) byFrom.set(e.from, []);
      byFrom.get(e.from).push({ e, route });
    }
    const baseAnchor = (route, from, branchIdx) => {
      const pts = route;
      if (!pts || pts.length < 2) return { x: 0, y: 0, anchor: "start" };
      // Prefer first segment that is not collinear with a sibling's first segment.
      let seg = 0;
      const siblings = byFrom.get(from.id) || [];
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p = pts[i], q = pts[i + 1];
        const shared = siblings.some(({ e: se, route: sr }) => {
          if (se.id === undefined) return false;
          if (sr === pts) return false;
          if (!sr || sr.length < 2) return false;
          const r = sr[0], t = sr[1];
          if (Math.abs(p.y - q.y) < 0.5 && Math.abs(r.y - t.y) < 0.5 && Math.abs(p.y - r.y) < 3) {
            const lo = Math.max(Math.min(p.x, q.x), Math.min(r.x, t.x));
            const hi = Math.min(Math.max(p.x, q.x), Math.max(r.x, t.x));
            return hi - lo > 8;
          }
          if (Math.abs(p.x - q.x) < 0.5 && Math.abs(r.x - t.x) < 0.5 && Math.abs(p.x - r.x) < 3) {
            const lo = Math.max(Math.min(p.y, q.y), Math.min(r.y, t.y));
            const hi = Math.min(Math.max(p.y, q.y), Math.max(r.y, t.y));
            return hi - lo > 8;
          }
          return false;
        });
        if (!shared) {
          seg = i;
          break;
        }
        seg = i;
      }
      const a = pts[seg];
      const b = pts[seg + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const off = branchIdx * 14;
      if (Math.abs(dx) >= Math.abs(dy)) {
        const dir = dx >= 0 ? 1 : -1;
        return { x: a.x + dir * (10 + off * 0.3), y: a.y - 7 - off * 0.35, anchor: dir > 0 ? "start" : "end" };
      }
      const dir = dy >= 0 ? 1 : -1;
      return { x: a.x + 8 + off, y: a.y + dir * 16, anchor: "start" };
    };
    for (const [fromId, list] of byFrom) {
      const from = byId.get(fromId);
      if (!from) continue;
      list.forEach((item, idx) => {
        anchors.set(item.e.id, baseAnchor(item.route, from, idx));
      });
    }
    // Nudge overlapping labels apart.
    const placed = [...anchors.entries()].map(([id, a]) => ({ id, ...a }));
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const A = placed[i];
        const B = placed[j];
        if (Math.hypot(A.x - B.x, A.y - B.y) < 16) {
          B.y += A.y <= B.y ? 14 : -14;
          B.x += A.x <= B.x ? 10 : -10;
          anchors.set(B.id, { x: B.x, y: B.y, anchor: B.anchor || "start" });
        }
      }
    }
    this._fc.labelAnchors = anchors;
  }

  _labelAnchor(route, from, to) {
    const pts = route?.length ? route : [{ x: 0, y: 0 }];
    let bestI = 0;
    let bestLen = -1;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const dx = pts[i + 1].x - pts[i].x;
      const dy = pts[i + 1].y - pts[i].y;
      const len = Math.hypot(dx, dy);
      if (len > bestLen) {
        bestLen = len;
        bestI = i;
      }
    }
    const a = pts[bestI];
    const b = pts[Math.min(bestI + 1, pts.length - 1)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let x = (a.x + b.x) / 2;
    let y = (a.y + b.y) / 2;
    // Offset a few px off the stroke, away from the arrowhead (not at the end).
    x += (-dy / len) * 10;
    y += (dx / len) * 10;
    const pushOut = (node) => {
      if (!node) return;
      const pad = 10;
      if (x > node.x - pad && x < node.x + node.width + pad && y > node.y - pad && y < node.y + node.height + pad) {
        y = node.y - 12;
      }
    };
    pushOut(from);
    pushOut(to);
    return { x, y };
  }

  _messageAttachX(node, y, towardX) {
    const acts = this.diagram.nodes.filter((n) => {
      if (n.type !== "activation") return false;
      if (y < n.y - 2 || y > n.y + n.height + 2) return false;
      const pcx = node.x + node.width / 2;
      const acx = n.x + n.width / 2;
      return Math.abs(acx - pcx) < Math.max(node.width, 48);
    });
    if (acts.length) {
      const act = acts[0];
      const acx = act.x + act.width / 2;
      return towardX >= acx ? act.x + act.width : act.x;
    }
    return node.x + node.width / 2;
  }

  _sequenceMessageRoute(from, to, y) {
    if (from.id === to.id) {
      const cx = this._messageAttachX(from, y, from.x + from.width + 80);
      const loop = 36;
      return [
        { x: cx, y },
        { x: cx + loop, y },
        { x: cx + loop, y: y + 18 },
        { x: cx, y: y + 18 },
      ];
    }
    const x1 = this._messageAttachX(from, y, to.x + to.width / 2);
    const x2 = this._messageAttachX(to, y, from.x + from.width / 2);
    return [
      { x: x1, y },
      { x: x2, y },
    ];
  }

  /** Intersection of centre→toward with the node border (rect / diamond / ellipse). */
  _borderPoint(node, towardX, towardY) {
    const w = Number(node.width) || 80;
    const h = Number(node.height) || 40;
    const cx = node.x + w / 2;
    const cy = node.y + h / 2;
    let dx = towardX - cx;
    let dy = towardY - cy;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return { x: cx, y: cy };
    const type = node.type;
    if (["decision", "relationship", "gateway_xor", "gateway_and"].includes(type)) {
      const sx = w / 2;
      const sy = h / 2;
      const t = 1 / (Math.abs(dx) / sx + Math.abs(dy) / sy);
      return { x: cx + dx * t, y: cy + dy * t };
    }
    if (["use_case", "attribute", "terminator", "start", "end", "delay"].includes(type)) {
      const rx = w / 2;
      const ry = h / 2;
      const t = 1 / Math.sqrt((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry));
      return { x: cx + dx * t, y: cy + dy * t };
    }
    const hw = w / 2;
    const hh = h / 2;
    const t = Math.min(hw / Math.abs(dx || 1e-9), hh / Math.abs(dy || 1e-9));
    return { x: cx + dx * t, y: cy + dy * t };
  }

  _edgePoints(from, to, edge = null) {
    if (this.diagram.diagram_type === "sequence" && edge) {
      // Sequence messages attach at lifeline centres — never clip to the header box.
      const yRaw = Number(edge.message_y ?? edge.meta?.message_y);
      const y = Number.isFinite(yRaw) ? yRaw : this.SEQUENCE_START_Y || 88;
      const route = this._sequenceMessageRoute(from, to, y);
      const a = route[0];
      const b = route[route.length - 1];
      return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    }
    const cx1 = from.x + from.width / 2;
    const cy1 = from.y + from.height / 2;
    const cx2 = to.x + to.width / 2;
    const cy2 = to.y + to.height / 2;
    const p1 = this._borderPoint(from, cx2, cy2);
    const p2 = this._borderPoint(to, cx1, cy1);
    return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }

  _facingSide(from, to) {
    const dx = to.x + to.width / 2 - (from.x + from.width / 2);
    const dy = to.y + to.height / 2 - (from.y + from.height / 2);
    if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
    return dy >= 0 ? "bottom" : "top";
  }

  _sideToward(node, side) {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    const pad = 80;
    if (side === "right") return { x: node.x + node.width + pad, y: cy };
    if (side === "left") return { x: node.x - pad, y: cy };
    if (side === "bottom") return { x: cx, y: node.y + node.height + pad };
    return { x: cx, y: node.y - pad };
  }

  _straightRoute(x1, y1, x2, y2) {
    return [
      { x: x1, y: y1 },
      { x: x2, y: y2 },
    ];
  }

  _useCaseRoute(x1, y1, x2, y2) {
    return this._straightRoute(x1, y1, x2, y2);
  }

  _erdRoute(x1, y1, x2, y2) {
    return this._straightRoute(x1, y1, x2, y2);
  }

  _classRoute(x1, y1, x2, y2) {
    return this._straightRoute(x1, y1, x2, y2);
  }

  _networkRoute(x1, y1, x2, y2) {
    return this._straightRoute(x1, y1, x2, y2);
  }

  _architectureRoute(x1, y1, x2, y2) {
    return this._straightRoute(x1, y1, x2, y2);
  }

  _routedEdgePath(from, to, edge, x1, y1, x2, y2) {
    const dtype = this.diagram.diagram_type;
    if (dtype === "flowchart") return this._flowchartRoute(from, to, edge);
    if (dtype === "use_case") return this._useCaseRoute(x1, y1, x2, y2);
    if (dtype === "erd") return this._erdRoute(x1, y1, x2, y2);
    if (dtype === "class_diagram") return this._classRoute(x1, y1, x2, y2);
    if (dtype === "network") return this._networkRoute(x1, y1, x2, y2);
    if (dtype === "architecture") return this._architectureRoute(x1, y1, x2, y2);
    if (dtype !== "swim_lane") return this._straightRoute(x1, y1, x2, y2);
    return this._swimLaneRoute(from, to, edge, x1, y1, x2, y2);
  }

  _swimLaneRoute(from, to, edge, x1, y1, x2, y2) {
    const label = String(edge.label || "").toLowerCase();
    const isLoop = y2 + 8 < y1 || (x2 + 40 < x1 && Math.abs(y2 - y1) > 20);
    const isNo = /\bno\b|\bfail|\breject|\bfalse\b/.test(label);
    const isYes = /\byes\b|\bok\b|\bsuccess|\btrue\b|\baccept/.test(label);
    const facing = this._facingSide(from, to);

    let exitSide = facing;
    if (from.type === "decision" || from.type === "gateway_xor") {
      if (isLoop) exitSide = facing === "bottom" ? "left" : "bottom";
      else if (isNo) exitSide = facing === "bottom" ? "left" : facing === "right" ? "bottom" : facing;
      else if (isYes) exitSide = facing;
    } else if (isLoop) {
      exitSide = "bottom";
    }
    let entrySide = this._facingSide(to, from);
    if (isLoop) entrySide = "left";

    const startToward = this._sideToward(from, exitSide);
    const endToward = this._sideToward(to, entrySide);
    const start = this._borderPoint(from, startToward.x, startToward.y);
    const end = this._borderPoint(to, endToward.x, endToward.y);

    let mids;
    if (isLoop) {
      const gutter = Math.min(from.x, to.x) - 56;
      const midY = Math.max(from.y + from.height, to.y + to.height) + 36;
      mids = [
        { x: start.x, y: midY },
        { x: gutter, y: midY },
        { x: gutter, y: end.y },
      ];
    } else if (exitSide === "right" || exitSide === "left") {
      const stub = exitSide === "right" ? start.x + 24 : start.x - 24;
      if (entrySide === "left" || entrySide === "right") {
        mids = [
          { x: stub, y: start.y },
          { x: stub, y: end.y },
        ];
      } else {
        mids = [{ x: end.x, y: start.y }];
      }
    } else {
      const stubY = exitSide === "bottom" ? start.y + 24 : start.y - 24;
      if (entrySide === "top" || entrySide === "bottom") {
        mids = [
          { x: start.x, y: stubY },
          { x: end.x, y: stubY },
        ];
      } else {
        mids = [{ x: start.x, y: end.y }];
      }
    }

    const route = [start, ...mids, end];
    return this._avoidObstacles(route, from, to);
  }

  // ---------------------------------------------------------------- 2.7.9 flowchart routing
  /** Back-edges from the graph (server edge.meta.back_edge, else a client DFS from Start). */
  _fcComputeBackEdges() {
    const edges = this.diagram.edges || [];
    const nodes = this.diagram.nodes || [];
    if (edges.some((e) => e.meta && Object.prototype.hasOwnProperty.call(e.meta, "back_edge"))) {
      return new Set(edges.filter((e) => e.meta?.back_edge).map((e) => e.id));
    }
    const pref = (label) => {
      const t = String(label || "").trim().toLowerCase();
      if (!t) return 1;
      if (/\b(no|fail\w*|invalid|reject\w*|declin\w*|denied|false|error|cancel\w*)\b/.test(t)) return 3;
      if (/\b(yes|ok|valid|success|approved|true|accept|continue)\b/.test(t)) return 0;
      return 2;
    };
    const outs = new Map();
    const indeg = new Map();
    edges.forEach((e, i) => {
      if (!outs.has(e.from)) outs.set(e.from, []);
      outs.get(e.from).push({ e, i });
      indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
    });
    for (const list of outs.values()) list.sort((a, b) => pref(a.e.label) - pref(b.e.label) || a.i - b.i);
    const byPos = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x);
    const endWords = /\b(end|stop|done|complete|completed|failed|placed|finish)\b/i;
    let roots = byPos.filter(
      (n) => ["terminator", "start"].includes(n.type) && !indeg.get(n.id) && !endWords.test(n.label || ""),
    );
    roots.sort((a, b) => (/start|begin/i.test(b.label || "") ? 1 : 0) - (/start|begin/i.test(a.label || "") ? 1 : 0));
    roots = [...roots, ...byPos.filter((n) => !indeg.get(n.id) && !roots.includes(n)), ...byPos];
    const color = new Map();
    const back = new Set();
    for (const root of roots) {
      if (color.get(root.id)) continue;
      const stack = [[root.id, 0]];
      color.set(root.id, 1);
      while (stack.length) {
        const top = stack[stack.length - 1];
        const list = outs.get(top[0]) || [];
        if (top[1] < list.length) {
          const { e } = list[top[1]];
          top[1] += 1;
          const c = color.get(e.to) || 0;
          if (c === 1) back.add(e.id);
          else if (c === 0) {
            color.set(e.to, 1);
            stack.push([e.to, 0]);
          }
        } else {
          color.set(top[0], 2);
          stack.pop();
        }
      }
    }
    return back;
  }

  _fcPrepare() {
    const nodes = this.diagram.nodes || [];
    const edges = this.diagram.edges || [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const back = this._fcComputeBackEdges();
    const flowNodes = nodes.filter((n) => n.type !== "text_box");
    const lanes = new Map();
    const pref = (label) => {
      const t = String(label || "").trim().toLowerCase();
      if (!t) return 1;
      if (/\b(no|fail\w*|invalid|reject\w*|declin\w*|denied|false|error|cancel\w*)\b/.test(t)) return 3;
      if (/\b(yes|ok|valid|success|approved|true|accept|continue)\b/.test(t)) return 0;
      return 2;
    };
    // Gutter lanes: back-edges whose vertical spans overlap get different lanes.
    const spans = [];
    for (const e of edges) {
      if (!back.has(e.id)) continue;
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) continue;
      const top = Math.min(a.y, b.y);
      const bot = Math.max(a.y + a.height, b.y + b.height);
      spans.push({ id: e.id, top, bot, span: bot - top });
    }
    spans.sort((p, q) => p.span - q.span);
    const laneUse = [];
    for (const it of spans) {
      let lane = 0;
      while ((laneUse[lane] || []).some((o) => !(o.bot < it.top - 6 || o.top > it.bot + 6))) lane += 1;
      (laneUse[lane] = laneUse[lane] || []).push(it);
      lanes.set(it.id, lane);
    }
    this._fc = { back, lanes, byId, routes: new Map(), used: new Map(), labelAnchors: new Map() };

    const markUsed = (id, side) => {
      if (!this._fc.used.has(id)) this._fc.used.set(id, new Set());
      this._fc.used.get(id).add(side);
    };
    const isUsed = (id, side) => Boolean(this._fc.used.get(id)?.has(side));
    const hitCount = (pts, a, b) => {
      let n = 0;
      for (let i = 0; i < pts.length - 1; i += 1) {
        for (const node of flowNodes) {
          if (node.id === a.id || node.id === b.id) continue;
          if (this._segmentHitsNode(pts[i], pts[i + 1], node)) n += 1;
        }
      }
      return n;
    };
    const length = (pts) => {
      let l = 0;
      for (let i = 0; i < pts.length - 1; i += 1) l += Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
      return l;
    };
    const ups = (pts) => {
      let n = 0;
      for (let i = 0; i < pts.length - 1; i += 1) if (pts[i + 1].y < pts[i].y - 1) n += 1;
      return n;
    };

    // Forward edges: main-line labels first so they claim the straight exits.
    const fwd = edges
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => !back.has(e.id) && byId.has(e.from) && byId.has(e.to))
      .map((x) => {
        const a = byId.get(x.e.from);
        const b = byId.get(x.e.to);
        const straight = Math.abs(a.x + a.width / 2 - (b.x + b.width / 2)) < 6 && b.y >= a.y + a.height - 4;
        return { ...x, straight };
      })
      // Straight-down continuations claim the bottom exit first, then main-line labels.
      .sort((p, q) => Number(q.straight) - Number(p.straight) || pref(p.e.label) - pref(q.e.label) || p.i - q.i);
    const placed = [];
    const crossings = (pts) => {
      let n = 0;
      for (let i = 0; i < pts.length - 1; i += 1) {
        for (const other of placed) {
          for (let j = 0; j < other.length - 1; j += 1) {
            if (this._fcSegmentsCross(pts[i], pts[i + 1], other[j], other[j + 1])) n += 1;
          }
        }
      }
      return n;
    };
    // Collinear overlap. Same-target lines may share only the last ~24px into the box.
    const overlaps = (pts, to) => {
      let n = 0;
      const lastIdx = pts.length - 2;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p = pts[i], q = pts[i + 1];
        for (const other of placed) {
          const sameTarget = to && other.to === to;
          const otherLast = other.length - 2;
          for (let j = 0; j < other.length - 1; j += 1) {
            const r = other[j], t = other[j + 1];
            let share = 0;
            if (Math.abs(p.y - q.y) < 0.5 && Math.abs(r.y - t.y) < 0.5 && Math.abs(p.y - r.y) < 3) {
              const lo = Math.max(Math.min(p.x, q.x), Math.min(r.x, t.x));
              const hi = Math.min(Math.max(p.x, q.x), Math.max(r.x, t.x));
              share = hi - lo;
            } else if (Math.abs(p.x - q.x) < 0.5 && Math.abs(r.x - t.x) < 0.5 && Math.abs(p.x - r.x) < 3) {
              const lo = Math.max(Math.min(p.y, q.y), Math.min(r.y, t.y));
              const hi = Math.min(Math.max(p.y, q.y), Math.max(r.y, t.y));
              share = hi - lo;
            }
            if (share <= 4) continue;
            if (sameTarget && i === lastIdx && j === otherLast) {
              if (share <= 24) continue; // allow short shared tip into the same box
              n += 1;
              continue;
            }
            n += 1;
          }
        }
      }
      return n;
    };
    const exitReuseCost = (node, exit) => {
      if (!isUsed(node.id, exit)) return 0;
      return ["decision", "gateway_xor"].includes(node.type) ? 1500 : 600;
    };
    const intoCount = new Map();
    const fromLaneCount = new Map();
    for (const { e } of fwd) {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      const laneShift = fromLaneCount.get(a.id) || 0;
      let cands = this._fcForwardCandidates(a, b, laneShift);
      const free = cands.filter((c) => !isUsed(a.id, c.exit));
      if (free.length) cands = free;
      const isNo = pref(e.label) === 3;
      const isDec = ["decision", "gateway_xor"].includes(a.type);
      const bottomTaken = isUsed(a.id, "bottom");
      const bottomBlocked = cands.every((c) => c.exit !== "bottom");
      let best = null;
      for (const c of cands) {
        let score =
          hitCount(c.pts, a, b) * 10000 + ups(c.pts) * 3000 + length(c.pts) + (c.pts.length - 2) * 30 + crossings(c.pts) * 150 +
          overlaps(c.pts, b.id) * 1200;
        score += exitReuseCost(a, c.exit);
        if (c.entry !== "top" && isUsed(b.id, c.entry)) score += 600;
        // Keep decision corners free for outgoing branches.
        if (["decision", "gateway_xor"].includes(b.type) && c.entry !== "top" && c.entry !== "bottom") {
          score += 1500;
        }
        // No-branch: only leave the straight drop when bottom is already taken or unavailable.
        if (isDec && isNo && c.exit === "bottom" && (bottomTaken || bottomBlocked)) score += 280;
        if (!best || score < best.score) best = { ...c, score };
      }
      if (!best) continue;
      let pts = best.score >= 10000 ? this._avoidObstacles(best.pts, a, b) : best.pts.map((p) => ({ ...p }));
      // Extra lines into the same box: share only the tip; offset entry 18px per prior inbound.
      const nInto = intoCount.get(b.id) || 0;
      if (nInto > 0 && pts.length >= 2) {
        const last = pts[pts.length - 1];
        const prev = pts[pts.length - 2];
        const towardSrc = (a.x + a.width / 2) >= (b.x + b.width / 2) ? -1 : 1;
        const dx = towardSrc * 18 * nInto;
        if (Math.abs(last.x - prev.x) < 0.5) {
          // vertical tip into top: shift approach x
          last.x += dx;
          prev.x += dx;
          if (pts.length >= 3 && Math.abs(pts[pts.length - 3].y - prev.y) < 0.5) {
            pts[pts.length - 3].y = prev.y;
          }
        } else if (Math.abs(last.y - prev.y) < 0.5) {
          last.y += (towardSrc > 0 ? 1 : -1) * 6 * nInto;
          prev.y = last.y;
        }
      }
      this._fc.routes.set(e.id, pts);
      pts.to = b.id;
      pts.exit = best.exit;
      pts.edgeId = e.id;
      placed.push(pts);
      markUsed(a.id, best.exit);
      if (best.entry !== "top") markUsed(b.id, best.entry);
      fromLaneCount.set(a.id, laneShift + 1);
      intoCount.set(b.id, nInto + 1);
    }
    this._fcBuildLabelAnchors(fwd, byId);

    // Back-edges: gutter on the left or right, entering beside or just above the target.
    for (const e of edges) {
      if (!back.has(e.id)) continue;
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) continue;
      const lane = lanes.get(e.id) || 0;
      const top = Math.min(a.y, b.y);
      const bot = Math.max(a.y + a.height, b.y + b.height);
      const band = flowNodes.filter((n) => n.y < bot + 4 && n.y + n.height > top - 4);
      const minX = Math.min(a.x, b.x, ...band.map((n) => n.x));
      const maxX = Math.max(a.x + a.width, b.x + b.width, ...band.map((n) => n.x + n.width));
      const cx2 = b.x + b.width / 2;
      let best = null;
      for (const side of ["left", "right"]) {
        const gx = side === "left" ? minX - 30 - lane * 22 : maxX + 30 + lane * 22;
        const sideP = this._fcSidePoint(a, side);
        const botP = this._fcSidePoint(a, "bottom");
        const exits = [
          { exit: side, pre: [sideP, { x: gx, y: sideP.y }] },
          { exit: "bottom", pre: [botP, { x: botP.x, y: botP.y + 16 + lane * 6 }, { x: gx, y: botP.y + 16 + lane * 6 }] },
        ];
        const endSide = this._fcSidePoint(b, side);
        const ex = cx2 + (side === "left" ? -18 : 18);
        const ey = b.y - 16 - lane * 6;
        const entries = [
          { entry: side, post: [{ x: gx, y: endSide.y }, endSide] },
          { entry: "top", post: [{ x: gx, y: ey }, { x: ex, y: ey }, { x: ex, y: this._fcDiamondTopY(b, ex) }] },
        ];
        for (const x of exits) {
          for (const y of entries) {
            const pts = [...x.pre, ...y.post];
            let score =
              hitCount(pts, a, b) * 10000 + length(pts) + (pts.length - 2) * 30 + crossings(pts) * 900 + overlaps(pts, b.id) * 2000;
            if (isUsed(a.id, x.exit)) score += 900;
            if (y.entry !== "top" && isUsed(b.id, y.entry)) score += 900;
            if (y.entry === "top") score += 80;
            if (x.exit === "bottom") score += 60;
            if (!best || score < best.score) best = { pts, score, exit: x.exit, entry: y.entry };
          }
        }
      }
      if (!best) continue;
      this._fc.routes.set(e.id, best.pts);
      best.pts.to = b.id;
      placed.push(best.pts);
      markUsed(a.id, best.exit);
      if (best.entry !== "top") markUsed(b.id, best.entry);
    }
  }

  /** Proper crossing of two axis-aligned segments (shared endpoints / T-joins do not count). */
  _fcSegmentsCross(a, b, c, d) {
    const h1 = Math.abs(a.y - b.y) < 0.5;
    const h2 = Math.abs(c.y - d.y) < 0.5;
    if (h1 === h2) return false;
    const [hA, hB, vA, vB] = h1 ? [a, b, c, d] : [c, d, a, b];
    const x = vA.x;
    const y = hA.y;
    const minx = Math.min(hA.x, hB.x) + 1;
    const maxx = Math.max(hA.x, hB.x) - 1;
    const miny = Math.min(vA.y, vB.y) + 1;
    const maxy = Math.max(vA.y, vB.y) - 1;
    return x > minx && x < maxx && y > miny && y < maxy;
  }

  _fcDiamondTopY(node, x) {
    const cx = node.x + node.width / 2;
    if (!["decision", "gateway_xor"].includes(node.type)) return node.y;
    const t = Math.min(1, Math.abs(x - cx) / (node.width / 2));
    return node.y + (node.height / 2) * t;
  }

  _fcSidePoint(node, side) {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    if (side === "right") return { x: node.x + node.width, y: cy };
    if (side === "left") return { x: node.x, y: cy };
    if (side === "bottom") return { x: cx, y: node.y + node.height };
    return { x: cx, y: node.y };
  }

  /** Orthogonal candidate routes for a forward (non-loop) flowchart edge. */
  _fcForwardCandidates(a, b, laneShift = 0) {
    const cx1 = a.x + a.width / 2;
    const cy1 = a.y + a.height / 2;
    const cx2 = b.x + b.width / 2;
    const cy2 = b.y + b.height / 2;
    const out = [];
    const bottom = this._fcSidePoint(a, "bottom");
    const topB = { x: cx2, y: this._fcDiamondTopY(b, cx2) };
    const below = b.y >= a.y + a.height - 4;
    const sameRow = !below && b.y < a.y + a.height && b.y + b.height > a.y;
    const toward = cx2 >= cx1 ? "right" : "left";
    const away = toward === "right" ? "left" : "right";
    const stagger = Math.max(0, Number(laneShift) || 0) * 16;
    const isDec = ["decision", "gateway_xor"].includes(a.type);
    if (sameRow) {
      const sToward = this._fcSidePoint(a, toward);
      const tAway = this._fcSidePoint(b, away);
      if (Math.abs(sToward.y - tAway.y) < 2) {
        out.push({ exit: toward, entry: away, pts: [sToward, tAway] });
      } else {
        const mx = (sToward.x + tAway.x) / 2;
        out.push({
          exit: toward,
          entry: away,
          pts: [sToward, { x: mx, y: sToward.y }, { x: mx, y: tAway.y }, tAway],
        });
      }
      const sAway = this._fcSidePoint(a, away);
      const tToward = this._fcSidePoint(b, toward);
      out.push({
        exit: away,
        entry: toward,
        pts: [sAway, { x: (sAway.x + tToward.x) / 2, y: sAway.y }, { x: (sAway.x + tToward.x) / 2, y: tToward.y }, tToward],
      });
      const gyBot = Math.max(a.y + a.height, b.y + b.height) + 18 + stagger;
      const tBot = this._fcSidePoint(b, "bottom");
      out.push({
        exit: "bottom",
        entry: "bottom",
        pts: [bottom, { x: bottom.x, y: gyBot }, { x: tBot.x, y: gyBot }, tBot],
      });
      const gyTop = Math.min(b.y, a.y) - 18 - stagger;
      const ta = this._fcSidePoint(a, "top");
      out.push({ exit: "top", entry: "top", pts: [ta, { x: ta.x, y: gyTop }, { x: cx2, y: gyTop }, { x: cx2, y: b.y }] });
      return out;
    }
    if (below) {
      const isBar = (n) => n.type === "connector_node" && this._isForkJoin(n);
      if (isBar(a) && cx2 > a.x + 4 && cx2 < a.x + a.width - 4) {
        out.push({ exit: `bar${Math.round(cx2)}`, entry: "top", pts: [{ x: cx2, y: a.y + a.height }, topB] });
      }
      if (isBar(b) && cx1 > b.x + 4 && cx1 < b.x + b.width - 4) {
        out.push({ exit: "bottom", entry: "top", pts: [bottom, { x: cx1, y: b.y }] });
      }
      if (Math.abs(cx1 - cx2) < 6) {
        out.push({ exit: "bottom", entry: "top", pts: [bottom, { x: bottom.x, y: topB.y }] });
      }
      const gy = Math.max(bottom.y + 14, b.y - 20) + stagger;
      // Bottom exit (straight / elbow).
      if (Math.abs(cx1 - cx2) >= 6) {
        out.push({ exit: "bottom", entry: "top", pts: [bottom, { x: bottom.x, y: gy }, { x: cx2, y: gy }, topB] });
      }
      // Distinct side exits so sibling decision branches leave different corners.
      for (const side of isDec ? ["right", "left"] : [toward]) {
        const s = this._fcSidePoint(a, side);
        const sx = s.x + (side === "right" ? 20 + stagger : -(20 + stagger));
        out.push({ exit: side, entry: "top", pts: [s, { x: sx, y: s.y }, { x: sx, y: gy }, { x: cx2, y: gy }, topB] });
        if ((side === "right" && cx2 > s.x + 10) || (side === "left" && cx2 < s.x - 10)) {
          out.push({ exit: side, entry: "top", pts: [s, { x: cx2, y: s.y }, topB] });
        }
      }
      if (Math.abs(cx1 - cx2) >= 6) {
        const tSide = this._fcSidePoint(b, away);
        if ((toward === "right" && tSide.x > cx1 + 10) || (toward === "left" && tSide.x < cx1 - 10)) {
          out.push({ exit: "bottom", entry: away, pts: [bottom, { x: bottom.x, y: tSide.y }, tSide] });
        }
      } else {
        for (const side of ["right", "left"]) {
          const s = this._fcSidePoint(a, side);
          const t = this._fcSidePoint(b, side);
          const gx = side === "right" ? Math.max(a.x + a.width, b.x + b.width) + 24 : Math.min(a.x, b.x) - 24;
          out.push({ exit: side, entry: side, pts: [s, { x: gx, y: s.y }, { x: gx, y: t.y }, t] });
        }
      }
      void cy1;
      void cy2;
      return out;
    }
    const s = this._fcSidePoint(a, "top");
    const t = this._fcSidePoint(b, "bottom");
    const midY = (s.y + t.y) / 2;
    out.push({ exit: "top", entry: "bottom", pts: [s, { x: s.x, y: midY }, { x: t.x, y: midY }, t] });
    for (const side of ["left", "right"]) {
      const ss = this._fcSidePoint(a, side);
      const ts = this._fcSidePoint(b, side === toward ? away : side);
      out.push({ exit: side, entry: away, pts: [ss, { x: ss.x + (side === "right" ? 24 : -24), y: ss.y }, { x: ss.x + (side === "right" ? 24 : -24), y: ts.y }, ts] });
    }
    const ts = this._fcSidePoint(b, away);
    out.push({ exit: "top", entry: away, pts: [s, { x: s.x, y: ts.y }, ts] });
    return out;
  }

  _flowchartRoute(from, to, edge) {
    if (!this._fc) this._fcPrepare();
    const pts = this._fc.routes.get(edge.id);
    if (pts) return pts;
    const ends = this._edgePoints(from, to, edge);
    return [
      { x: ends.x1, y: ends.y1 },
      { x: ends.x2, y: ends.y2 },
    ];
  }

  _segmentHitsNode(a, b, n) {
    const pad = 4;
    const minx = Math.min(a.x, b.x);
    const maxx = Math.max(a.x, b.x);
    const miny = Math.min(a.y, b.y);
    const maxy = Math.max(a.y, b.y);
    return !(
      maxx < n.x - pad ||
      minx > n.x + n.width + pad ||
      maxy < n.y - pad ||
      miny > n.y + n.height + pad
    );
  }

  _avoidObstacles(pts, from, to) {
    const skip = new Set([from.id, to.id]);
    const blockers = this.diagram.nodes.filter(
      (n) =>
        !skip.has(n.id) &&
        !["pool", "lane", "system_boundary", "package", "fragment"].includes(n.type),
    );
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = out[out.length - 1];
      const b = pts[i + 1];
      const hits = blockers.filter((n) => this._segmentHitsNode(a, b, n));
      if (!hits.length) {
        out.push(b);
        continue;
      }
      const n = hits.reduce((best, cur) =>
        cur.width * cur.height > best.width * best.height ? cur : best,
      );
      const vertical = Math.abs(a.x - b.x) < 1;
      if (vertical) {
        const left = n.x - 20;
        const right = n.x + n.width + 20;
        const side = Math.abs(a.x - left) <= Math.abs(a.x - right) ? left : right;
        out.push({ x: side, y: a.y }, { x: side, y: b.y }, b);
      } else {
        const above = n.y - 20;
        const below = n.y + n.height + 20;
        const side = Math.abs(a.y - above) <= Math.abs(a.y - below) ? above : below;
        out.push({ x: a.x, y: side }, { x: b.x, y: side }, b);
      }
    }
    return out;
  }

  _applyEdgeMarkers(line, edge) {
    const t = edge.type;
    line.removeAttribute("marker-start");
    line.removeAttribute("marker-end");

    if (t === "association" || t === "network_link" || t === "identifying") {
      if (t === "identifying") line.setAttribute("stroke-width", "2.5");
      return;
    }
    if (t === "composition") {
      line.setAttribute("marker-end", "url(#diamond-filled)");
      return;
    }
    if (t === "aggregation") {
      line.setAttribute("marker-end", "url(#diamond-end)");
      return;
    }
    if (t === "inheritance" || t === "generalization" || t === "realization") {
      line.setAttribute("marker-end", "url(#triangle-hollow)");
      return;
    }
    if (t === "dependency" || t === "include" || t === "extend" || t === "message_flow") {
      line.setAttribute("marker-end", "url(#arrow-open)");
      return;
    }
    if (t === "async_message" || t === "return_message") {
      line.setAttribute("marker-end", "url(#triangle-hollow)");
      return;
    }
    if (t === "one") {
      line.setAttribute("marker-end", "url(#cf-one)");
      return;
    }
    if (t === "many") {
      line.setAttribute("marker-end", "url(#cf-many)");
      return;
    }
    if (t === "one_or_many") {
      line.setAttribute("marker-end", "url(#cf-one-many)");
      return;
    }
    if (t === "zero_or_one") {
      line.setAttribute("marker-end", "url(#cf-zero-one)");
      return;
    }
    if (t === "zero_or_many") {
      line.setAttribute("marker-end", "url(#cf-zero-many)");
      return;
    }
    if (t === "one_to_one") {
      line.setAttribute("marker-start", "url(#cf-one-start)");
      line.setAttribute("marker-end", "url(#cf-one)");
      return;
    }
    if (t === "one_to_many") {
      line.setAttribute("marker-start", "url(#cf-one-start)");
      line.setAttribute("marker-end", "url(#cf-many)");
      return;
    }
    if (t === "many_to_many") {
      line.setAttribute("marker-start", "url(#cf-many-start)");
      line.setAttribute("marker-end", "url(#cf-many)");
      return;
    }
    line.setAttribute("marker-end", "url(#arrow)");
  }

  _drawNodes() {
    this.nodesLayer.innerHTML = "";
    this.overlayLayer.innerHTML = "";

    const zOrder = (type) => (["system_boundary", "pool", "lane", "package", "fragment"].includes(type) ? 0 : 1);
    const sorted = [...this.diagram.nodes].sort(
      (a, b) => zOrder(a.type) - zOrder(b.type) || a.y - b.y || a.x - b.x,
    );

    for (const node of sorted) {
      const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      g.setAttribute("data-id", node.id);
      g.setAttribute("data-kind", "node");
      g.setAttribute(
        "class",
        `diagram-node node-${node.type}${this.selectedIds.has(node.id) ? " is-selected" : ""}${
          this.connectFrom === node.id ? " is-connect-from" : ""
        }${this._ddClass(node.id)}`,
      );
      if (this.highlightIds?.has(node.id) && this.highlightColor) {
        g.style.setProperty("--dd-color", this.highlightColor);
      }
      g.setAttribute("transform", `translate(${node.x}, ${node.y})`);

      this._maybeGrowNodeForLabel(node);
      this._drawNodeShape(g, node);
      this._appendNodeLabel(g, node);

      this.nodesLayer.appendChild(g);
    }

    this._drawSelectionHandles();
  }

  _drawSelectionHandles() {
    for (const node of this.diagram.nodes) {
      if (!this.selectedIds.has(node.id)) continue;
      const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      g.setAttribute("class", "selection-handles selection-handles-node");
      g.setAttribute("pointer-events", "none");
      const pad = 6;
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", node.x - pad);
      rect.setAttribute("y", node.y - pad);
      rect.setAttribute("width", node.width + pad * 2);
      rect.setAttribute("height", node.height + pad * 2);
      rect.setAttribute("fill", "rgba(37, 99, 235, 0.08)");
      rect.setAttribute("stroke", "#2563eb");
      rect.setAttribute("stroke-width", "2");
      rect.setAttribute("stroke-dasharray", "6 4");
      rect.setAttribute("rx", "8");
      g.appendChild(rect);
      this.overlayLayer.appendChild(g);
    }

    for (const edge of this.diagram.edges) {
      if (!this.selectedIds.has(edge.id)) continue;
      const from = this.diagram.nodes.find((n) => n.id === edge.from);
      const to = this.diagram.nodes.find((n) => n.id === edge.to);
      if (!from || !to) continue;
      const { x1, y1, x2, y2 } = this._edgePoints(from, to, edge);
      const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      g.setAttribute("class", "selection-handles selection-handles-edge");
      g.setAttribute("pointer-events", "none");
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("x1", x1);
      line.setAttribute("y1", y1);
      line.setAttribute("x2", x2);
      line.setAttribute("y2", y2);
      line.setAttribute("stroke", "#2563eb");
      line.setAttribute("stroke-width", "3");
      line.setAttribute("stroke-dasharray", "8 5");
      line.setAttribute("stroke-linecap", "round");
      g.appendChild(line);
      for (const [cx, cy] of [
        [x1, y1],
        [x2, y2],
        [(x1 + x2) / 2, (y1 + y2) / 2],
      ]) {
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", cx);
        dot.setAttribute("cy", cy);
        dot.setAttribute("r", 5);
        dot.setAttribute("fill", "#2563eb");
        dot.setAttribute("stroke", "#fff");
        dot.setAttribute("stroke-width", "2");
        g.appendChild(dot);
      }
      this.overlayLayer.appendChild(g);
    }
  }

  _drawNodeShape(g, node) {
    const { type, width: w, height: h } = node;
    const ns = "http://www.w3.org/2000/svg";

    if (type === "actor") {
      // Stick figure uses FIXED proportions (~72×96 toolbox default).
      // Sequence layout may stretch node.height for hit-testing / message span,
      // but legs must never scale to h — draw a dashed lifeline below the feet instead.
      const cx = w / 2;
      const hipY = 58;
      const footY = 88;
      // Name sits ~124; dashed lifeline starts under the label
      const lifeStartY = 140;

      // Invisible hit target so thin stick-figure strokes are easy to click/drag
      const hit = document.createElementNS(ns, "rect");
      hit.setAttribute("x", 0);
      hit.setAttribute("y", 0);
      hit.setAttribute("width", w);
      hit.setAttribute("height", Math.min(h, 136));
      hit.setAttribute("fill", "transparent");
      hit.setAttribute("pointer-events", "all");
      g.appendChild(hit);

      const head = document.createElementNS(ns, "circle");
      head.setAttribute("cx", cx);
      head.setAttribute("cy", 18);
      head.setAttribute("r", 12);
      head.setAttribute("fill", "none");
      head.setAttribute("stroke", "#0f172a");
      head.setAttribute("stroke-width", "2");
      const body = document.createElementNS(ns, "line");
      body.setAttribute("x1", cx);
      body.setAttribute("y1", 30);
      body.setAttribute("x2", cx);
      body.setAttribute("y2", hipY);
      body.setAttribute("stroke", "#0f172a");
      body.setAttribute("stroke-width", "2");
      const arms = document.createElementNS(ns, "line");
      arms.setAttribute("x1", cx - 18);
      arms.setAttribute("y1", 40);
      arms.setAttribute("x2", cx + 18);
      arms.setAttribute("y2", 40);
      arms.setAttribute("stroke", "#0f172a");
      arms.setAttribute("stroke-width", "2");
      const legs = document.createElementNS(ns, "path");
      legs.setAttribute("d", `M ${cx} ${hipY} L ${cx - 14} ${footY} M ${cx} ${hipY} L ${cx + 14} ${footY}`);
      legs.setAttribute("stroke", "#0f172a");
      legs.setAttribute("stroke-width", "2");
      legs.setAttribute("fill", "none");
      g.append(head, body, arms, legs);

      if (h > lifeStartY + 8) {
        const life = document.createElementNS(ns, "line");
        life.setAttribute("x1", cx);
        life.setAttribute("y1", lifeStartY);
        life.setAttribute("x2", cx);
        life.setAttribute("y2", h);
        life.setAttribute("stroke", "#0f172a");
        life.setAttribute("stroke-width", "2");
        life.setAttribute("stroke-dasharray", "6 4");
        g.appendChild(life);
      }
      return;
    }

    if (type === "use_case") {
      const el = document.createElementNS(ns, "ellipse");
      el.setAttribute("cx", w / 2);
      el.setAttribute("cy", h / 2);
      el.setAttribute("rx", w / 2 - 2);
      el.setAttribute("ry", h / 2 - 2);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "system_boundary") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 8);
      rect.setAttribute("fill", "rgba(255,255,255,0.55)");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      rect.setAttribute("stroke-dasharray", "8 4");
      g.appendChild(rect);
      const title = document.createElementNS(ns, "text");
      title.setAttribute("x", 12);
      title.setAttribute("y", 22);
      title.setAttribute("class", "boundary-label");
      title.textContent = node.label;
      g.appendChild(title);
      return;
    }

    if (type === "note") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "1.5");
      g.appendChild(rect);
      return;
    }

    if (type === "entity" || type === "weak_entity") {
      // Table-style entity: header + attribute compartment (labels via _appendClassCompartments)
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 4);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", type === "weak_entity" ? "3" : "2");
      g.appendChild(rect);
      if (type === "weak_entity") {
        const inner = document.createElementNS(ns, "rect");
        inner.setAttribute("x", 4);
        inner.setAttribute("y", 4);
        inner.setAttribute("width", w - 8);
        inner.setAttribute("height", h - 8);
        inner.setAttribute("rx", 2);
        inner.setAttribute("fill", "none");
        inner.setAttribute("stroke", "#0f172a");
        inner.setAttribute("stroke-width", "1.5");
        g.appendChild(inner);
      }
      const headerH = 28;
      const div = document.createElementNS(ns, "line");
      div.setAttribute("x1", 0);
      div.setAttribute("y1", headerH);
      div.setAttribute("x2", w);
      div.setAttribute("y2", headerH);
      div.setAttribute("stroke", "#0f172a");
      div.setAttribute("stroke-width", "1.5");
      g.appendChild(div);
      return;
    }

    if (type === "attribute") {
      const el = document.createElementNS(ns, "ellipse");
      el.setAttribute("cx", w / 2);
      el.setAttribute("cy", h / 2);
      el.setAttribute("rx", w / 2 - 2);
      el.setAttribute("ry", h / 2 - 2);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "relationship") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute(
        "points",
        `${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "pool") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 6);
      rect.setAttribute("fill", "rgba(255,255,255,0.55)");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      const band = document.createElementNS(ns, "rect");
      band.setAttribute("width", 28);
      band.setAttribute("height", h);
      band.setAttribute("fill", "#ffffff");
      band.setAttribute("stroke", "#0f172a");
      band.setAttribute("stroke-width", "1.5");
      g.appendChild(band);
      return;
    }

    if (type === "lane") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("fill", "rgba(255,255,255,0.7)");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "1.5");
      g.appendChild(rect);
      const divider = document.createElementNS(ns, "line");
      divider.setAttribute("x1", 120);
      divider.setAttribute("y1", 0);
      divider.setAttribute("x2", 120);
      divider.setAttribute("y2", h);
      divider.setAttribute("stroke", "#0f172a");
      divider.setAttribute("stroke-width", "1.5");
      g.appendChild(divider);
      return;
    }

    if (type === "decision" || type === "gateway_xor" || type === "gateway_and") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute(
        "points",
        `${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      const cx = w / 2;
      const cy = h / 2;
      if (type === "gateway_xor" || (type === "decision" && this.diagram.diagram_type === "swim_lane")) {
        const xMark = document.createElementNS(ns, "path");
        const s = Math.min(w, h) * 0.22;
        xMark.setAttribute("d", `M ${cx - s} ${cy - s} L ${cx + s} ${cy + s} M ${cx + s} ${cy - s} L ${cx - s} ${cy + s}`);
        xMark.setAttribute("stroke", "#0f172a");
        xMark.setAttribute("stroke-width", "2.5");
        xMark.setAttribute("stroke-linecap", "round");
        g.appendChild(xMark);
      } else if (type === "gateway_and") {
        const plus = document.createElementNS(ns, "path");
        const s = Math.min(w, h) * 0.22;
        plus.setAttribute("d", `M ${cx - s} ${cy} L ${cx + s} ${cy} M ${cx} ${cy - s} L ${cx} ${cy + s}`);
        plus.setAttribute("stroke", "#0f172a");
        plus.setAttribute("stroke-width", "2.5");
        plus.setAttribute("stroke-linecap", "round");
        g.appendChild(plus);
      }
      return;
    }

    // BPMN start/end = event circles; flowchart terminator stays stadium
    if (type === "start" || type === "end") {
      const r = Math.min(w, h) / 2 - 2;
      const el = document.createElementNS(ns, "circle");
      el.setAttribute("cx", w / 2);
      el.setAttribute("cy", h / 2);
      el.setAttribute("r", r);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", type === "end" ? "3.5" : "2.5");
      g.appendChild(el);
      if (type === "end") {
        const inner = document.createElementNS(ns, "circle");
        inner.setAttribute("cx", w / 2);
        inner.setAttribute("cy", h / 2);
        inner.setAttribute("r", Math.max(4, r - 5));
        inner.setAttribute("fill", "none");
        inner.setAttribute("stroke", "#0f172a");
        inner.setAttribute("stroke-width", "2");
        g.appendChild(inner);
      }
      return;
    }

    if (type === "terminator") {
      const el = document.createElementNS(ns, "rect");
      el.setAttribute("width", w);
      el.setAttribute("height", h);
      el.setAttribute("rx", h / 2);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "service") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 10);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      const bar = document.createElementNS(ns, "rect");
      bar.setAttribute("width", w);
      bar.setAttribute("height", 10);
      bar.setAttribute("rx", 10);
      bar.setAttribute("fill", "#0f172a");
      g.appendChild(bar);
      return;
    }

    if (type === "api") {
      // Hexagon-ish gateway look (distinct from service)
      const el = document.createElementNS(ns, "polygon");
      const inset = 18;
      el.setAttribute(
        "points",
        `${inset},2 ${w - inset},2 ${w - 2},${h / 2} ${w - inset},${h - 2} ${inset},${h - 2} 2,${h / 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2.5");
      g.appendChild(el);
      return;
    }

    if (type === "input" || type === "parallelogram") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute(
        "points",
        `16,2 ${w - 2},2 ${w - 16},${h - 2} 2,${h - 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "document") {
      const path = document.createElementNS(ns, "path");
      path.setAttribute(
        "d",
        `M 2 2 H ${w - 2} V ${h - 14} Q ${w / 2} ${h + 4} 2 ${h - 14} Z`,
      );
      path.setAttribute("fill", "#ffffff");
      path.setAttribute("stroke", "#0f172a");
      path.setAttribute("stroke-width", "2");
      g.appendChild(path);
      return;
    }

    if (type === "data_store") {
      const body = document.createElementNS(ns, "path");
      body.setAttribute(
        "d",
        `M 8 8 Q ${w / 2} 0 ${w - 8} 8 V ${h - 8} Q ${w / 2} ${h} 8 ${h - 8} Z`,
      );
      body.setAttribute("fill", "#ffffff");
      body.setAttribute("stroke", "#0f172a");
      body.setAttribute("stroke-width", "2");
      g.appendChild(body);
      return;
    }

    if (type === "text_box") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 4);
      rect.setAttribute("fill", "#fff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "1.5");
      g.appendChild(rect);
      return;
    }

    if (type === "package" || type === "fragment") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 6);
      rect.setAttribute("fill", "rgba(255,255,255,0.55)");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      if (type === "fragment") rect.setAttribute("stroke-dasharray", "4 3");
      g.appendChild(rect);
      const tab = document.createElementNS(ns, "rect");
      tab.setAttribute("x", 8);
      tab.setAttribute("y", type === "fragment" ? 8 : -12);
      tab.setAttribute("width", Math.min(100, w - 16));
      tab.setAttribute("height", 20);
      tab.setAttribute("rx", 4);
      tab.setAttribute("fill", "#ffffff");
      tab.setAttribute("stroke", "#0f172a");
      g.appendChild(tab);
      return;
    }

    if (type === "subprocess") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", 4);
      rect.setAttribute("y", 4);
      rect.setAttribute("width", w - 8);
      rect.setAttribute("height", h - 8);
      rect.setAttribute("rx", 8);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      const inner = document.createElementNS(ns, "rect");
      inner.setAttribute("width", w);
      inner.setAttribute("height", h);
      inner.setAttribute("rx", 10);
      inner.setAttribute("fill", "none");
      inner.setAttribute("stroke", "#0f172a");
      inner.setAttribute("stroke-width", "2");
      g.appendChild(inner);
      return;
    }

    if (type === "manual_input" || type === "preparation") {
      const el = document.createElementNS(ns, "polygon");
      if (type === "preparation") {
        el.setAttribute("points", `2,${h / 2} ${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2}`);
      } else {
        el.setAttribute("points", `2,2 ${w - 12},2 ${w - 2},${h - 2} 12,${h - 2}`);
      }
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "display") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 4);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", 8);
      line.setAttribute("y1", h - 10);
      line.setAttribute("x2", w - 8);
      line.setAttribute("y2", h - 10);
      line.setAttribute("stroke", "#0f172a");
      g.appendChild(line);
      return;
    }

    if (type === "delay") {
      const el = document.createElementNS(ns, "path");
      el.setAttribute("d", `M 4 ${h / 2} Q 4 4 ${w / 2} 4 Q ${w - 4} 4 ${w - 4} ${h / 2} Q ${w - 4} ${h - 4} ${w / 2} ${h - 4} Q 4 ${h - 4} 4 ${h / 2}`);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "connector_node" && this.diagram.diagram_type === "flowchart" && this._isForkJoin(node)) {
      // 2.7.9: Fork / Join drawn as a flat parallel bar.
      const el = document.createElementNS(ns, "rect");
      el.setAttribute("x", 0);
      el.setAttribute("y", 0);
      el.setAttribute("width", w);
      el.setAttribute("height", h);
      el.setAttribute("rx", 3);
      el.setAttribute("fill", "#1e293b");
      el.setAttribute("stroke", "#1e293b");
      g.appendChild(el);
      return;
    }

    if (type === "connector_node") {
      // Hidden helper junction — keep hit target tiny/invisible (no stray blue diamond).
      const el = document.createElementNS(ns, "circle");
      el.setAttribute("cx", w / 2);
      el.setAttribute("cy", h / 2);
      el.setAttribute("r", 3);
      el.setAttribute("fill", "transparent");
      el.setAttribute("stroke", "transparent");
      g.appendChild(el);
      return;
    }

    if (type === "off_page") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute("points", `2,2 ${w - 2},2 ${w - 2},${h - 2} ${w / 2},${h - 2} 2,${h - 2}`);
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "lifeline") {
      const box = document.createElementNS(ns, "rect");
      box.setAttribute("x", 8);
      box.setAttribute("width", w - 16);
      box.setAttribute("height", 36);
      box.setAttribute("rx", 4);
      box.setAttribute("fill", "#fff");
      box.setAttribute("stroke", "#0f172a");
      box.setAttribute("stroke-width", "2");
      g.appendChild(box);
      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", w / 2);
      line.setAttribute("y1", 36);
      line.setAttribute("x2", w / 2);
      line.setAttribute("y2", h);
      line.setAttribute("stroke", "#0f172a");
      line.setAttribute("stroke-width", "2");
      line.setAttribute("stroke-dasharray", "6 4");
      g.appendChild(line);
      return;
    }

    if (type === "object") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 6);
      rect.setAttribute("fill", "#fff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      return;
    }

    if (type === "activation") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "1.5");
      g.appendChild(rect);
      return;
    }

    if (type === "class" || type === "interface" || type === "enum") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("fill", "#fff");
      rect.setAttribute("stroke", "#1e293b");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      const line1 = document.createElementNS(ns, "line");
      line1.setAttribute("x1", 0);
      line1.setAttribute("y1", 28);
      line1.setAttribute("x2", w);
      line1.setAttribute("y2", 28);
      line1.setAttribute("stroke", "#1e293b");
      g.appendChild(line1);
      const line2 = document.createElementNS(ns, "line");
      line2.setAttribute("x1", 0);
      line2.setAttribute("y1", 52);
      line2.setAttribute("x2", w);
      line2.setAttribute("y2", 52);
      line2.setAttribute("stroke", "#1e293b");
      g.appendChild(line2);
      return;
    }

    if (type === "cloud") {
      const path = document.createElementNS(ns, "path");
      path.setAttribute(
        "d",
        `M ${w * 0.2} ${h * 0.65} Q 0 ${h * 0.45} ${w * 0.15} ${h * 0.35} Q ${w * 0.1} ${h * 0.1} ${w * 0.4} ${h * 0.15} Q ${w * 0.55} 0 ${w * 0.75} ${h * 0.12} Q ${w} ${h * 0.15} ${w * 0.92} ${h * 0.4} Q ${w} ${h * 0.65} ${w * 0.75} ${h * 0.65} Z`,
      );
      path.setAttribute("fill", "#ffffff");
      path.setAttribute("stroke", "#0f172a");
      path.setAttribute("stroke-width", "2");
      g.appendChild(path);
      return;
    }

    if (type === "router" || type === "switch") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute(
        "points",
        type === "router"
          ? `${w / 2},2 ${w - 2},${h * 0.35} ${w * 0.72},${h - 2} ${w * 0.28},${h - 2} 2,${h * 0.35}`
          : `8,2 ${w - 8},2 ${w - 2},${h - 2} 2,${h - 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      return;
    }

    if (type === "firewall") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", w);
      rect.setAttribute("height", h);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "3");
      g.appendChild(rect);
      return;
    }

    if (type === "server") {
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", 12);
      rect.setAttribute("width", w - 24);
      rect.setAttribute("height", h);
      rect.setAttribute("rx", 4);
      rect.setAttribute("fill", "#ffffff");
      rect.setAttribute("stroke", "#0f172a");
      rect.setAttribute("stroke-width", "2");
      g.appendChild(rect);
      for (let i = 1; i <= 3; i += 1) {
        const slot = document.createElementNS(ns, "line");
        slot.setAttribute("x1", 16);
        slot.setAttribute("x2", w - 16);
        slot.setAttribute("y1", (h / 4) * i);
        slot.setAttribute("y2", (h / 4) * i);
        slot.setAttribute("stroke", "#0f172a");
        g.appendChild(slot);
      }
      return;
    }

    if (type === "client" || type === "workstation") {
      const screen = document.createElementNS(ns, "rect");
      screen.setAttribute("x", 8);
      screen.setAttribute("y", 6);
      screen.setAttribute("width", w - 16);
      screen.setAttribute("height", h - 22);
      screen.setAttribute("rx", 3);
      screen.setAttribute("fill", "#fff");
      screen.setAttribute("stroke", "#0f172a");
      screen.setAttribute("stroke-width", "2");
      g.appendChild(screen);
      const base = document.createElementNS(ns, "rect");
      base.setAttribute("x", w / 2 - 14);
      base.setAttribute("y", h - 14);
      base.setAttribute("width", 28);
      base.setAttribute("height", 8);
      base.setAttribute("fill", "#0f172a");
      g.appendChild(base);
      return;
    }

    if (type === "load_balancer") {
      const el = document.createElementNS(ns, "polygon");
      el.setAttribute(
        "points",
        `${w * 0.2},2 ${w * 0.8},2 ${w - 2},${h / 2} ${w * 0.8},${h - 2} ${w * 0.2},${h - 2} 2,${h / 2}`,
      );
      el.setAttribute("fill", "#ffffff");
      el.setAttribute("stroke", "#0f172a");
      el.setAttribute("stroke-width", "2");
      g.appendChild(el);
      const tag = document.createElementNS(ns, "text");
      tag.setAttribute("x", w / 2);
      tag.setAttribute("y", h / 2 + 4);
      tag.setAttribute("text-anchor", "middle");
      tag.setAttribute("class", "node-label");
      tag.setAttribute("font-size", "9");
      tag.setAttribute("font-weight", "700");
      tag.textContent = "LB";
      g.appendChild(tag);
      return;
    }

    // process and default rectangle
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("width", w);
    rect.setAttribute("height", h);
    rect.setAttribute("rx", 8);
    rect.setAttribute("fill", "#ffffff");
    rect.setAttribute("stroke", "#0f172a");
    rect.setAttribute("stroke-width", "2");
    g.appendChild(rect);
  }

  _labelLayout(node) {
    const type = node.type;
    const w = node.width;
    const h = node.height;
    const isFc = this.diagram.diagram_type === "flowchart";
    const fontSize = isFc ? this._fcNodeFont() : this.BASE_FONT;

    if (["decision", "relationship", "gateway_xor", "gateway_and"].includes(type)) {
      return {
        cx: w / 2,
        cy: h / 2,
        maxW: Math.max(36, w * 0.62),
        maxH: Math.max(28, h * 0.62),
        fontSize: isFc ? fontSize : Math.max(9, this.BASE_FONT),
        align: "middle",
      };
    }
    if (["input", "parallelogram", "manual_input", "preparation"].includes(type)) {
      return { cx: w / 2, cy: h / 2, maxW: Math.max(36, w - 40), maxH: Math.max(20, h - 14), fontSize, align: "middle" };
    }
    if (type === "terminator") {
      return { cx: w / 2, cy: h / 2, maxW: Math.max(36, w - 28), maxH: Math.max(18, h - 12), fontSize, align: "middle" };
    }
    if (type === "use_case" || type === "attribute") {
      return { cx: w / 2, cy: h / 2, maxW: Math.max(36, w - 20), maxH: Math.max(20, h - 14), fontSize: 9, align: "middle" };
    }
    if (type === "api") {
      return {
        cx: w / 2,
        cy: h / 2,
        maxW: Math.max(48, w - 28),
        maxH: Math.max(24, h - 12),
        fontSize: Math.max(9.5, fontSize),
        align: "middle",
      };
    }
    if (type === "fragment") {
      return {
        cx: Math.min(58, w / 2),
        cy: 18,
        maxW: Math.max(48, Math.min(110, w - 24)),
        maxH: 18,
        fontSize: Math.max(9, fontSize),
        align: "top",
      };
    }
    if (["package", "cloud", "service"].includes(type)) {
      return {
        cx: w / 2,
        cy: 16,
        maxW: Math.max(48, w - 16),
        maxH: 40,
        fontSize: Math.max(9.5, fontSize),
        align: "top",
      };
    }
    if (type === "lifeline" || type === "object") {
      return {
        cx: w / 2,
        cy: 18,
        maxW: Math.max(48, w - 10),
        maxH: 36,
        fontSize: Math.max(9.5, fontSize),
        align: "top",
      };
    }
    return {
      cx: w / 2,
      cy: h / 2,
      maxW: Math.max(40, w - 16),
      maxH: Math.max(20, h - 12),
      fontSize,
      align: "middle",
    };
  }

  _canGrowLabelNode(type) {
    return [
      "process",
      "subprocess",
      "input",
      "parallelogram",
      "document",
      "text_box",
      "terminator",
      "manual_input",
      "preparation",
      "data_store",
      "decision",
      "relationship",
      "use_case",
      "api",
      "service",
      "lifeline",
      "object",
      "class",
      "interface",
      "gateway_xor",
      "gateway_and",
    ].includes(type);
  }

  _maybeGrowNodeForLabel(node) {
    if (!node?.label || !this._canGrowLabelNode(node.type)) return;
    const layout = this._labelLayout(node);
    const raw = String(node.label).replace(/\s+/g, " ").trim();
    // Sequence / object headers: size width to the full label first (avoid wrap spill).
    if (node.type === "lifeline" || node.type === "object") {
      const neededW = Math.ceil(raw.length * layout.fontSize * 0.58 + 20);
      node.width = Math.min(240, Math.max(node.width, neededW, 96));
      return;
    }
    // Use a tall budget so wrap measures true line count, then grow the node to fit.
    const lines = this._wrapLabelLines(raw, layout.maxW, layout.fontSize, 400);
    const lineHeight = layout.fontSize + 2;
    const neededH = lines.length * lineHeight + (layout.align === "top" ? 20 : 16);
    if (neededH > node.height) {
      node.height = Math.min(220, Math.ceil(neededH));
    }
    const longest = Math.max(...lines.map((l) => l.length), 1);
    const neededW = Math.ceil(longest * layout.fontSize * 0.56 + (node.width - layout.maxW));
    if (neededW > node.width) {
      const nextW = Math.min(280, Math.max(node.width, neededW));
      if (["decision", "relationship", "gateway_xor", "gateway_and"].includes(node.type)) {
        const side = Math.min(180, Math.max(nextW, neededH, node.height));
        node.width = side;
        node.height = side;
      } else {
        node.width = nextW;
      }
    }
  }

  _isForkJoin(node) {
    return /\b(fork|join|parallel|split|sync)\b/i.test(String(node?.label || ""));
  }

  _appendNodeLabel(g, node) {
    if (!node?.label) return;
    const type = node.type;

    if (type === "connector_node" && this.diagram.diagram_type === "flowchart" && this._isForkJoin(node)) {
      // A bare "Fork"/"Join" bar is self-explanatory; only descriptive labels are drawn.
      if (/^\s*(fork|join|parallel|split|sync)\s*$/i.test(String(node.label))) return;
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", node.width + 8);
      label.setAttribute("y", node.height / 2 + 4);
      label.setAttribute("text-anchor", "start");
      label.setAttribute("class", "node-label");
      label.setAttribute("style", `font-size:${this._fcEdgeFont()}px;fill:#475569`);
      label.textContent = node.label;
      g.appendChild(label);
      return;
    }

    if (type === "actor") {
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", node.width / 2);
      label.setAttribute("y", 124);
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("class", "node-label");
      label.textContent = node.label;
      g.appendChild(label);
      return;
    }

    if (type === "lane" || type === "pool") {
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", 16);
      label.setAttribute("y", 28);
      label.setAttribute("class", "lane-label");
      label.textContent = node.label;
      g.appendChild(label);
      return;
    }

    if (type === "system_boundary") {
      return; // title drawn with shape
    }

    if (["class", "interface", "enum", "entity", "weak_entity"].includes(type)) {
      this._appendClassCompartments(g, node);
      return;
    }

    if (type === "start" || type === "end") {
      return; // BPMN events are unlabeled icons
    }

    if (type === "gateway_xor" || type === "gateway_and") {
      return; // glyph only
    }

    const layout = this._labelLayout(node);
    this._appendWrappedLabel(
      g,
      node.label,
      layout.cx,
      layout.cy,
      layout.maxW,
      layout.maxH,
      layout.fontSize,
      { align: layout.align },
    );
  }

  _appendWrappedLabel(parent, text, cx, cy, maxWidth, maxHeight, fontSize = null, opts = {}) {
    if (fontSize == null) fontSize = this.BASE_FONT;
    const align = opts.align || "middle";
    const lines = this._wrapLabelLines(String(text), maxWidth, fontSize, maxHeight);
    const lineHeight = fontSize + 2;
    const startY =
      align === "top" ? cy + fontSize : cy - ((lines.length - 1) * lineHeight) / 2;
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.setAttribute("x", cx);
    label.setAttribute("y", startY);
    label.setAttribute("text-anchor", "middle");
    label.setAttribute("class", "node-label");
    lines.forEach((line, index) => {
      const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
      tspan.setAttribute("x", cx);
      tspan.setAttribute("dy", index === 0 ? 0 : lineHeight);
      tspan.setAttribute("font-size", String(fontSize));
      tspan.textContent = line;
      label.appendChild(tspan);
    });
    parent.appendChild(label);
  }

  _wrapLabelLines(text, maxWidth, fontSize, maxHeight) {
    const decoded = this._decodeLabel(text).trim();
    const approxChar = Math.max(4, Math.floor(maxWidth / (fontSize * 0.56)));
    const maxLines = Math.max(1, Math.floor(maxHeight / (fontSize + 2)));
    // Word-boundary wrap; hard-break only when a single token is wider than the box.
    const rawTokens = decoded.split(/\n+/).flatMap((para) => para.split(/\s+/)).filter(Boolean);
    const tokens = [];
    for (const part of rawTokens) {
      if (part.length <= approxChar) tokens.push(part);
      else {
        for (let i = 0; i < part.length; i += approxChar) tokens.push(part.slice(i, i + approxChar));
      }
    }

    const lines = [];
    let current = "";
    for (const token of tokens) {
      const next = current ? `${current} ${token}` : token;
      if (next.length > approxChar && current) {
        lines.push(current);
        current = token;
        if (lines.length >= maxLines) {
          current = "";
          break;
        }
      } else {
        current = next;
      }
    }
    if (current && lines.length < maxLines) lines.push(current);

    if (!lines.length) lines.push(tokens[0] || " ");
    if (lines.length > maxLines) lines.length = maxLines;

    const full = decoded.replace(/\s+/g, " ");
    const shown = lines.join(" ");
    if (lines.length === maxLines && full.length > shown.length) {
      const last = lines[maxLines - 1];
      const cut = last.lastIndexOf(" ");
      if (cut > 2) lines[maxLines - 1] = `${last.slice(0, cut)}…`;
      else if (last.length > 2) lines[maxLines - 1] = `${last.slice(0, last.length - 1)}…`;
      else lines[maxLines - 1] = `${last}…`;
    }
    return lines;
  }

  _decodeLabel(label) {
    // Gemini often emits literal backslash-n instead of real newlines
    return String(label ?? "")
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\n")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
  }

  _appendClassCompartments(g, node) {
    const ns = "http://www.w3.org/2000/svg";
    const raw = this._decodeLabel(node.label);
    // Split on real newlines OR literal "--" compartment markers
    const sections = raw
      .split(/\n-{2,}\n|\n--\n|(?:^|\n)\s*--\s*(?:\n|$)|\|--\|/)
      .map((s) => s.trim())
      .filter((s, i, arr) => s || i === 0 || i < arr.length - 1);

    let title = (sections[0] || "").split("\n")[0].trim();
    title = title.replace(/^«\s*interface\s*»\s*/i, "").trim();

    const bodyLines = [];
    for (let i = 1; i < sections.length; i += 1) {
      for (const line of sections[i].split("\n")) {
        const trimmed = line.trim();
        if (trimmed && trimmed !== "--") bodyLines.push(trimmed);
      }
    }

    // Fallback: single blob with spaces — still show full label as wrapped lines
    if (!bodyLines.length && sections[0] && sections[0].includes("\n")) {
      const extra = sections[0].split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
      bodyLines.push(...extra);
    }

    if (node.type === "interface") {
      const tag = document.createElementNS(ns, "text");
      tag.setAttribute("x", node.width / 2);
      tag.setAttribute("y", 14);
      tag.setAttribute("text-anchor", "middle");
      tag.setAttribute("class", "node-label");
      tag.setAttribute("font-size", "8");
      tag.textContent = "«interface»";
      g.appendChild(tag);
    }

    const name = document.createElementNS(ns, "text");
    name.setAttribute("x", node.width / 2);
    name.setAttribute("y", node.type === "interface" ? 26 : 16);
    name.setAttribute("text-anchor", "middle");
    name.setAttribute("class", "node-label");
    name.setAttribute("font-size", "10");
    name.setAttribute("font-weight", "600");
    const fallbackName =
      node.type === "interface"
        ? "Interface"
        : node.type === "entity" || node.type === "weak_entity"
          ? "Entity"
          : "Class";
    name.textContent = title || fallbackName;
    g.appendChild(name);

    const lineHeight = 12;
    const startY = node.type === "interface" ? 44 : 36;
    const maxLines = Math.max(0, Math.floor((node.height - startY - 6) / lineHeight));
    if (bodyLines.length && maxLines > 0) {
      const text = document.createElementNS(ns, "text");
      text.setAttribute("x", 8);
      text.setAttribute("y", startY);
      text.setAttribute("class", "node-label");
      text.setAttribute("font-size", "9");
      bodyLines.slice(0, maxLines).forEach((line, index) => {
        const tspan = document.createElementNS(ns, "tspan");
        tspan.setAttribute("x", 8);
        tspan.setAttribute("dy", index === 0 ? 0 : lineHeight);
        tspan.textContent = line;
        text.appendChild(tspan);
      });
      g.appendChild(text);
    }
  }
}
