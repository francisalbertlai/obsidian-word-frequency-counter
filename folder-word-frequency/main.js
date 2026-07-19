'use strict';

const { Plugin, ItemView, PluginSettingTab, Setting, FuzzySuggestModal, TFolder, TFile, Notice } = require('obsidian');

const VIEW_TYPE = 'folder-word-frequency-view';

const DEFAULT_STOPWORDS = new Set(('a,about,above,after,again,against,all,also,am,an,and,any,are,aren\'t,as,at,be,because,been,before,being,below,between,both,but,by,can,can\'t,cannot,could,couldn\'t,did,didn\'t,do,does,doesn\'t,doing,don\'t,down,during,each,few,for,from,further,get,got,had,hadn\'t,has,hasn\'t,have,haven\'t,having,he,he\'d,he\'ll,he\'s,her,here,here\'s,hers,herself,him,himself,his,how,how\'s,i,i\'d,i\'ll,i\'m,i\'ve,if,in,into,is,isn\'t,it,it\'s,its,itself,just,let\'s,like,me,more,most,mustn\'t,my,myself,no,nor,not,of,off,on,once,one,only,or,other,ought,our,ours,ourselves,out,over,own,same,shan\'t,she,she\'d,she\'ll,she\'s,should,shouldn\'t,so,some,such,than,that,that\'s,the,their,theirs,them,themselves,then,there,there\'s,these,they,they\'d,they\'ll,they\'re,they\'ve,this,those,through,to,too,under,until,up,very,was,wasn\'t,we,we\'d,we\'ll,we\'re,we\'ve,were,weren\'t,what,what\'s,when,when\'s,where,where\'s,which,while,who,who\'s,whom,why,why\'s,will,with,won\'t,would,wouldn\'t,you,you\'d,you\'ll,you\'re,you\'ve,your,yours,yourself,yourselves').split(','));

const DEFAULT_SETTINGS = {
  topN: 40,
  minWordLength: 3,
  includeSubfolders: true,
  extraStopwords: '',
  stripCodeBlocks: true,
  stripLinksUrls: true,
  // network settings
  windowSize: 5,
  maxNodes: 60,
  minEdgeCount: 2
};

const CLUSTER_COLORS = [
  '#e05252', '#4a9fe0', '#4fb06d', '#d8a13a', '#9a6fd0',
  '#3ab5b0', '#c9be4a', '#d067a8', '#8a9a3a', '#c07a4a', '#6a7fd0'
];

// ---------- text processing ----------

function cleanMarkdown(text, settings) {
  let t = text;
  t = t.replace(/^---\n[\s\S]*?\n---\n/, '');
  if (settings.stripCodeBlocks) {
    t = t.replace(/```[\s\S]*?```/g, ' ');
    t = t.replace(/`[^`]*`/g, ' ');
  }
  if (settings.stripLinksUrls) {
    t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    t = t.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2');
    t = t.replace(/\[\[([^\]]*)\]\]/g, '$1');
    t = t.replace(/https?:\/\/\S+/g, ' ');
  }
  t = t.replace(/#[\w\/-]+/g, ' ');
  return t;
}

// Returns the filtered token stream (kept words in order of appearance)
function tokenize(text, settings, stopwords) {
  const tokens = [];
  const re = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    const w = m[0].toLowerCase().replace(/’/g, "'");
    if (w.length < settings.minWordLength) continue;
    if (/^\d+$/.test(w)) continue;
    if (stopwords.has(w)) continue;
    tokens.push(w);
  }
  return tokens;
}

// ---------- folder picker ----------

class FolderPickerModal extends FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.setPlaceholder('Choose a folder to analyze…');
  }
  getItems() {
    const folders = [];
    const walk = (folder) => {
      folders.push(folder);
      for (const child of folder.children) {
        if (child instanceof TFolder) walk(child);
      }
    };
    walk(this.app.vault.getRoot());
    return folders;
  }
  getItemText(folder) {
    return folder.path === '/' ? '/ (entire vault)' : folder.path;
  }
  onChooseItem(folder) {
    this.onChoose(folder);
  }
}

// ---------- clustering (label propagation) ----------

function clusterize(nodes, edges) {
  // adjacency with weights
  const adj = new Map(); // word -> [{word, w}]
  for (const n of nodes) adj.set(n.word, []);
  for (const e of edges) {
    adj.get(e.a).push({ word: e.b, w: e.strength });
    adj.get(e.b).push({ word: e.a, w: e.strength });
  }
  const label = new Map();
  nodes.forEach((n, i) => label.set(n.word, i));

  const order = nodes.map(n => n.word);
  for (let iter = 0; iter < 12; iter++) {
    let changed = 0;
    // shuffle order each pass
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const w of order) {
      const tally = new Map();
      for (const nb of adj.get(w)) {
        const l = label.get(nb.word);
        tally.set(l, (tally.get(l) || 0) + nb.w);
      }
      if (tally.size === 0) continue;
      let best = label.get(w), bestW = -1;
      for (const [l, wt] of tally) {
        if (wt > bestW) { bestW = wt; best = l; }
      }
      if (best !== label.get(w)) { label.set(w, best); changed++; }
    }
    if (changed === 0) break;
  }
  // renumber clusters compactly, largest first
  const sizes = new Map();
  for (const l of label.values()) sizes.set(l, (sizes.get(l) || 0) + 1);
  const sorted = [...sizes.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const remap = new Map(sorted.map((l, i) => [l, i]));
  for (const n of nodes) n.cluster = remap.get(label.get(n.word));
}

// ---------- results view ----------

class WordFrequencyView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.results = [];
    this.network = null;   // {nodes:[{word,count,x,y,vx,vy,cluster}], edges:[{a,b,count,strength}]}
    this.folderPath = null;
    this.fileCount = 0;
    this.totalWords = 0;
    this.filter = '';
    this.mode = 'bars';    // 'bars' | 'network'
    this.sim = null;       // animation state
    this.hoverNode = null;
    this.transform = { x: 0, y: 0, k: 1 };
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Folder word frequency'; }
  getIcon() { return 'bar-chart-horizontal'; }

  setResults(folderPath, results, network, fileCount, totalWords) {
    this.folderPath = folderPath;
    this.results = results;
    this.network = network;
    this.fileCount = fileCount;
    this.totalWords = totalWords;
    this.transform = { x: 0, y: 0, k: 1 };
    this.render();
  }

  async onOpen() { this.render(); }
  async onClose() { this.stopSim(); }

  stopSim() {
    if (this.sim) { cancelAnimationFrame(this.sim.raf); this.sim = null; }
  }

  render() {
    this.stopSim();
    const container = this.contentEl;
    container.empty();
    container.addClass('fwf-container');

    const header = container.createDiv({ cls: 'fwf-header' });
    const topRow = header.createDiv({ cls: 'fwf-top-row' });
    const btn = topRow.createEl('button', { text: 'Analyze a folder…', cls: 'fwf-analyze-btn' });
    btn.addEventListener('click', () => this.plugin.pickFolderAndAnalyze());

    if (this.folderPath) {
      const tabs = topRow.createDiv({ cls: 'fwf-tabs' });
      const barsTab = tabs.createEl('button', { text: 'Bars', cls: 'fwf-tab' + (this.mode === 'bars' ? ' is-active' : '') });
      const netTab = tabs.createEl('button', { text: 'Network', cls: 'fwf-tab' + (this.mode === 'network' ? ' is-active' : '') });
      barsTab.addEventListener('click', () => { this.mode = 'bars'; this.render(); });
      netTab.addEventListener('click', () => { this.mode = 'network'; this.render(); });
    }

    if (!this.folderPath) {
      container.createDiv({ cls: 'fwf-empty', text: 'No folder analyzed yet. Click the button above or run the "Analyze folder word frequency" command.' });
      return;
    }

    header.createDiv({
      cls: 'fwf-meta',
      text: `${this.folderPath === '/' ? 'Entire vault' : this.folderPath} — ${this.fileCount} notes, ${this.totalWords.toLocaleString()} counted words`
    });

    if (this.mode === 'bars') this.renderBarsMode(container);
    else this.renderNetworkMode(container);
  }

  // ----- bars -----

  renderBarsMode(container) {
    const filterEl = container.createEl('input', { type: 'text', placeholder: 'Filter words…', cls: 'fwf-filter' });
    filterEl.value = this.filter;
    const chartEl = container.createDiv({ cls: 'fwf-chart' });
    filterEl.addEventListener('input', () => {
      this.filter = filterEl.value.toLowerCase();
      this.renderBars(chartEl);
    });
    this.renderBars(chartEl);
  }

  renderBars(chartEl) {
    chartEl.empty();
    const topN = this.plugin.settings.topN;
    const shown = this.results
      .filter(r => !this.filter || r.word.includes(this.filter))
      .slice(0, topN);

    if (shown.length === 0) {
      chartEl.createDiv({ cls: 'fwf-empty', text: 'No words match.' });
      return;
    }
    const max = shown[0].count;
    for (const { word, count } of shown) {
      const row = chartEl.createDiv({ cls: 'fwf-row' });
      row.createDiv({ cls: 'fwf-word', text: word });
      const barWrap = row.createDiv({ cls: 'fwf-bar-wrap' });
      const bar = barWrap.createDiv({ cls: 'fwf-bar' });
      bar.style.width = Math.max(2, (count / max) * 100) + '%';
      row.createDiv({ cls: 'fwf-count', text: String(count) });
      row.addEventListener('click', () => this.openSearch(word));
    }
  }

  openSearch(word) {
    const search = this.app.internalPlugins.getPluginById('global-search');
    if (search && search.instance) search.instance.openGlobalSearch(word);
  }

  // ----- network -----

  renderNetworkMode(container) {
    const net = this.network;
    if (!net || net.nodes.length === 0) {
      container.createDiv({ cls: 'fwf-empty', text: 'No network data. Re-run the analysis (older results may predate the network feature), or lower the minimum edge count in settings.' });
      return;
    }

    const hint = container.createDiv({ cls: 'fwf-meta fwf-hint' });
    hint.setText(`${net.nodes.length} words, ${net.edges.length} connections · window ±${this.plugin.settings.windowSize} words · drag nodes, scroll to zoom, drag background to pan, click a node to search`);

    const wrap = container.createDiv({ cls: 'fwf-canvas-wrap' });
    const canvas = wrap.createEl('canvas', { cls: 'fwf-canvas' });
    this.setupCanvas(canvas, wrap, net);
  }

  setupCanvas(canvas, wrap, net) {
    const dpr = window.devicePixelRatio || 1;
    const resize = () => {
      const r = wrap.getBoundingClientRect();
      canvas.width = Math.max(100, r.width) * dpr;
      canvas.height = Math.max(100, r.height) * dpr;
      canvas.style.width = r.width + 'px';
      canvas.style.height = r.height + 'px';
    };
    resize();
    this.registerDomEvent(window, 'resize', resize);

    const ctx = canvas.getContext('2d');
    const nodes = net.nodes;
    const edges = net.edges;
    const idx = new Map(nodes.map((n, i) => [n.word, i]));

    // neighbor sets for hover highlighting
    const neighbors = new Map(nodes.map(n => [n.word, new Set([n.word])]));
    for (const e of edges) {
      neighbors.get(e.a).add(e.b);
      neighbors.get(e.b).add(e.a);
    }

    // init positions if not laid out yet: cluster-seeded circle
    if (!nodes[0].hasPos) {
      const clusters = new Set(nodes.map(n => n.cluster));
      const clusterAngle = new Map([...clusters].map((c, i) => [c, (i / clusters.size) * Math.PI * 2]));
      for (const n of nodes) {
        const a = clusterAngle.get(n.cluster) + (Math.random() - 0.5);
        const r = 120 + Math.random() * 80;
        n.x = Math.cos(a) * r;
        n.y = Math.sin(a) * r;
        n.vx = 0; n.vy = 0;
        n.hasPos = true;
      }
    }

    const maxCount = Math.max(...nodes.map(n => n.count));
    const maxStrength = Math.max(...edges.map(e => e.strength), 1);
    const radius = (n) => 4 + 14 * Math.sqrt(n.count / maxCount);

    let alpha = 1;
    const restart = () => { alpha = Math.max(alpha, 0.5); };

    const tick = () => {
      // repulsion O(n^2) — fine for <=150 nodes
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          let dx = a.x - b.x, dy = a.y - b.y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 1) { d2 = 1; dx = Math.random() - 0.5; dy = Math.random() - 0.5; }
          const f = 900 / d2;
          const d = Math.sqrt(d2);
          const fx = (dx / d) * f, fy = (dy / d) * f;
          a.vx += fx; a.vy += fy;
          b.vx -= fx; b.vy -= fy;
        }
      }
      // springs
      for (const e of edges) {
        const a = nodes[idx.get(e.a)], b = nodes[idx.get(e.b)];
        const dx = b.x - a.x, dy = b.y - a.y;
        const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        const w = e.strength / maxStrength;               // 0..1
        const target = 140 - 90 * w;                      // stronger ties sit closer
        const k = 0.02 + 0.05 * w;
        const f = k * (d - target);
        const fx = (dx / d) * f, fy = (dy / d) * f;
        a.vx += fx; a.vy += fy;
        b.vx -= fx; b.vy -= fy;
      }
      // gravity + integrate
      for (const n of nodes) {
        n.vx += -n.x * 0.005;
        n.vy += -n.y * 0.005;
        if (n.fixed) { n.vx = 0; n.vy = 0; continue; }
        n.vx *= 0.6; n.vy *= 0.6;
        n.x += n.vx * alpha;
        n.y += n.vy * alpha;
      }
      alpha *= 0.995;
    };

    const styles = getComputedStyle(document.body);
    const textColor = styles.getPropertyValue('--text-normal').trim() || '#ddd';
    const mutedColor = styles.getPropertyValue('--text-faint').trim() || '#888';

    const draw = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
      const w = canvas.width / dpr, h = canvas.height / dpr;
      ctx.translate(w / 2 + this.transform.x, h / 2 + this.transform.y);
      ctx.scale(this.transform.k, this.transform.k);

      const hover = this.hoverNode;
      const nbSet = hover ? neighbors.get(hover) : null;

      // edges
      for (const e of edges) {
        const a = nodes[idx.get(e.a)], b = nodes[idx.get(e.b)];
        const dim = hover && !(nbSet.has(e.a) && nbSet.has(e.b));
        const wgt = e.strength / maxStrength;
        ctx.strokeStyle = mutedColor;
        ctx.globalAlpha = dim ? 0.05 : 0.15 + 0.5 * wgt;
        ctx.lineWidth = (0.5 + 3 * wgt) / this.transform.k;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // nodes
      for (const n of nodes) {
        const dim = hover && !nbSet.has(n.word);
        const r = radius(n);
        ctx.globalAlpha = dim ? 0.15 : 1;
        ctx.fillStyle = CLUSTER_COLORS[n.cluster % CLUSTER_COLORS.length];
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fill();
      }

      // labels (draw after nodes so they sit on top)
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const n of nodes) {
        const dim = hover && !nbSet.has(n.word);
        if (dim) continue;
        const r = radius(n);
        const big = n.count / maxCount > 0.25 || this.transform.k > 1.4 || (hover && nbSet.has(n.word));
        if (!big) continue;
        const fs = Math.max(9, Math.min(15, 9 + 6 * (n.count / maxCount))) / Math.sqrt(this.transform.k);
        ctx.font = `${fs}px var(--font-interface, sans-serif)`;
        ctx.fillStyle = textColor;
        ctx.globalAlpha = 0.95;
        ctx.fillText(n.word, n.x, n.y + r + 2);
      }
      ctx.globalAlpha = 1;
    };

    const loop = () => {
      if (alpha > 0.02) tick();
      draw();
      this.sim = { raf: requestAnimationFrame(loop) };
    };
    this.stopSim();
    loop();

    // ---- interaction ----
    const toWorld = (mx, my) => {
      const w = canvas.width / dpr, h = canvas.height / dpr;
      return {
        x: (mx - w / 2 - this.transform.x) / this.transform.k,
        y: (my - h / 2 - this.transform.y) / this.transform.k
      };
    };
    const nodeAt = (mx, my) => {
      const p = toWorld(mx, my);
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        const r = radius(n) + 3;
        const dx = p.x - n.x, dy = p.y - n.y;
        if (dx * dx + dy * dy <= r * r) return n;
      }
      return null;
    };

    let dragNode = null, panning = false, lastX = 0, lastY = 0, moved = false;

    this.registerDomEvent(canvas, 'mousedown', (ev) => {
      const r = canvas.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      const n = nodeAt(mx, my);
      moved = false;
      lastX = ev.clientX; lastY = ev.clientY;
      if (n) { dragNode = n; n.fixed = true; }
      else panning = true;
    });
    this.registerDomEvent(window, 'mousemove', (ev) => {
      const r = canvas.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      if (dragNode) {
        const p = toWorld(mx, my);
        dragNode.x = p.x; dragNode.y = p.y;
        moved = true;
        restart();
      } else if (panning) {
        this.transform.x += ev.clientX - lastX;
        this.transform.y += ev.clientY - lastY;
        lastX = ev.clientX; lastY = ev.clientY;
        moved = true;
      } else {
        const n = nodeAt(mx, my);
        const w = n ? n.word : null;
        if (w !== this.hoverNode) {
          this.hoverNode = w;
          canvas.style.cursor = n ? 'pointer' : 'grab';
        }
      }
    });
    this.registerDomEvent(window, 'mouseup', () => {
      if (dragNode) {
        if (!moved) this.openSearch(dragNode.word);
        dragNode.fixed = false;
        dragNode = null;
      }
      panning = false;
    });
    this.registerDomEvent(canvas, 'wheel', (ev) => {
      ev.preventDefault();
      const r = canvas.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      const w = canvas.width / dpr, h = canvas.height / dpr;
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      const k2 = Math.min(6, Math.max(0.25, this.transform.k * factor));
      // zoom around cursor
      const px = mx - w / 2, py = my - h / 2;
      this.transform.x = px - ((px - this.transform.x) / this.transform.k) * k2;
      this.transform.y = py - ((py - this.transform.y) / this.transform.k) * k2;
      this.transform.k = k2;
    });
  }
}

// ---------- settings ----------

class FwfSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Frequency chart').setHeading();

    new Setting(containerEl)
      .setName('Number of words to show')
      .setDesc('How many of the top words appear in the bar chart.')
      .addSlider(s => s.setLimits(10, 200, 5).setValue(this.plugin.settings.topN).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.topN = v; await this.plugin.saveSettings(); this.plugin.refreshView(); }));

    new Setting(containerEl)
      .setName('Minimum word length')
      .setDesc('Ignore words shorter than this.')
      .addSlider(s => s.setLimits(1, 10, 1).setValue(this.plugin.settings.minWordLength).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.minWordLength = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Include subfolders')
      .addToggle(t => t.setValue(this.plugin.settings.includeSubfolders)
        .onChange(async (v) => { this.plugin.settings.includeSubfolders = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Strip code blocks')
      .addToggle(t => t.setValue(this.plugin.settings.stripCodeBlocks)
        .onChange(async (v) => { this.plugin.settings.stripCodeBlocks = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Strip links and URLs')
      .setDesc('Removes URLs and link syntax but keeps the display text of links.')
      .addToggle(t => t.setValue(this.plugin.settings.stripLinksUrls)
        .onChange(async (v) => { this.plugin.settings.stripLinksUrls = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Extra words to ignore')
      .setDesc('Comma-separated. Added on top of the built-in common-word list.')
      .addTextArea(t => t.setPlaceholder('e.g. really, thing, stuff').setValue(this.plugin.settings.extraStopwords)
        .onChange(async (v) => { this.plugin.settings.extraStopwords = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName('Network graph').setHeading();

    new Setting(containerEl)
      .setName('Proximity window (words)')
      .setDesc('Two words are considered connected when they appear within this many words of each other. Closer pairs get stronger ties.')
      .addSlider(s => s.setLimits(2, 20, 1).setValue(this.plugin.settings.windowSize).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.windowSize = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Max nodes')
      .setDesc('The network uses the N most frequent words as nodes. Higher values get busier and slower.')
      .addSlider(s => s.setLimits(20, 150, 5).setValue(this.plugin.settings.maxNodes).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.maxNodes = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Minimum co-occurrences per edge')
      .setDesc('Hide connections between word pairs that occur near each other fewer times than this. Raise it to de-clutter.')
      .addSlider(s => s.setLimits(1, 20, 1).setValue(this.plugin.settings.minEdgeCount).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.minEdgeCount = v; await this.plugin.saveSettings(); }));

    containerEl.createDiv({ cls: 'setting-item-description', text: 'Window, node, and edge settings take effect the next time you run an analysis.' });
  }
}

// ---------- plugin ----------

class FolderWordFrequencyPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new WordFrequencyView(leaf, this));

    this.addRibbonIcon('bar-chart-horizontal', 'Analyze folder word frequency', () => {
      this.pickFolderAndAnalyze();
    });

    this.addCommand({
      id: 'analyze-folder',
      name: 'Analyze folder word frequency',
      callback: () => this.pickFolderAndAnalyze()
    });

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFolder) {
        menu.addItem((item) => {
          item.setTitle('Word frequency of this folder')
            .setIcon('bar-chart-horizontal')
            .onClick(() => this.analyzeFolder(file));
        });
      }
    }));

    this.addSettingTab(new FwfSettingTab(this.app, this));
  }

  onunload() {}

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }

  buildStopwords() {
    const sw = new Set(DEFAULT_STOPWORDS);
    for (const w of this.settings.extraStopwords.split(',')) {
      const t = w.trim().toLowerCase();
      if (t) sw.add(t);
    }
    return sw;
  }

  pickFolderAndAnalyze() {
    new FolderPickerModal(this.app, (folder) => this.analyzeFolder(folder)).open();
  }

  collectFiles(folder) {
    const files = [];
    const walk = (f) => {
      for (const child of f.children) {
        if (child instanceof TFile && child.extension === 'md') files.push(child);
        else if (child instanceof TFolder && this.settings.includeSubfolders) walk(child);
      }
    };
    walk(folder);
    return files;
  }

  async analyzeFolder(folder) {
    const files = this.collectFiles(folder);
    if (files.length === 0) {
      new Notice('No markdown files found in that folder.');
      return;
    }
    const notice = new Notice(`Analyzing ${files.length} notes…`, 0);
    const stopwords = this.buildStopwords();
    const totals = new Map();
    let totalWords = 0;
    const tokenStreams = [];

    try {
      // pass 1: frequencies (keep token streams for pass 2)
      for (const file of files) {
        const raw = await this.app.vault.cachedRead(file);
        const tokens = tokenize(cleanMarkdown(raw, this.settings), this.settings, stopwords);
        tokenStreams.push(tokens);
        for (const w of tokens) {
          totals.set(w, (totals.get(w) || 0) + 1);
          totalWords++;
        }
      }

      const results = [...totals.entries()]
        .map(([word, count]) => ({ word, count }))
        .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));

      // pass 2: co-occurrence among the top maxNodes words
      const topWords = new Set(results.slice(0, this.settings.maxNodes).map(r => r.word));
      const win = this.settings.windowSize;
      const pair = new Map(); // "a\u0000b" -> {count, strength}

      for (const tokens of tokenStreams) {
        for (let i = 0; i < tokens.length; i++) {
          const a = tokens[i];
          if (!topWords.has(a)) continue;
          const end = Math.min(tokens.length, i + win + 1);
          for (let j = i + 1; j < end; j++) {
            const b = tokens[j];
            if (!topWords.has(b) || a === b) continue;
            const key = a < b ? a + '\u0000' + b : b + '\u0000' + a;
            let rec = pair.get(key);
            if (!rec) { rec = { count: 0, strength: 0 }; pair.set(key, rec); }
            rec.count += 1;
            rec.strength += 1 / (j - i); // closer words contribute more
          }
        }
      }

      const edges = [];
      for (const [key, rec] of pair) {
        if (rec.count < this.settings.minEdgeCount) continue;
        const [a, b] = key.split('\u0000');
        edges.push({ a, b, count: rec.count, strength: rec.strength });
      }

      // only keep nodes that have at least one visible edge (isolated nodes clutter the graph)
      const connected = new Set();
      for (const e of edges) { connected.add(e.a); connected.add(e.b); }
      const nodes = results
        .slice(0, this.settings.maxNodes)
        .filter(r => connected.has(r.word))
        .map(r => ({ word: r.word, count: r.count }));

      clusterize(nodes, edges);

      const view = await this.activateView();
      view.setResults(folder.path, results, { nodes, edges }, files.length, totalWords);
    } finally {
      notice.hide();
    }
  }

  async activateView() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    return leaf.view;
  }

  refreshView() {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (leaf && leaf.view instanceof WordFrequencyView && leaf.view.mode === 'bars') leaf.view.render();
  }
}

module.exports = FolderWordFrequencyPlugin;
