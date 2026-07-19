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
  stripLinksUrls: true
};

// ---------- text processing ----------

function cleanMarkdown(text, settings) {
  let t = text;
  // YAML frontmatter
  t = t.replace(/^---\n[\s\S]*?\n---\n/, '');
  if (settings.stripCodeBlocks) {
    t = t.replace(/```[\s\S]*?```/g, ' ');
    t = t.replace(/`[^`]*`/g, ' ');
  }
  if (settings.stripLinksUrls) {
    // markdown links: keep display text
    t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    // wikilinks with alias: keep alias; plain wikilinks: keep name
    t = t.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2');
    t = t.replace(/\[\[([^\]]*)\]\]/g, '$1');
    // bare URLs
    t = t.replace(/https?:\/\/\S+/g, ' ');
  }
  // tags, headings markers, emphasis chars
  t = t.replace(/#[\w\/-]+/g, ' ');
  return t;
}

function countWords(text, settings, stopwords) {
  const counts = new Map();
  // Unicode-aware word match (letters + apostrophes)
  const re = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    const w = m[0].toLowerCase().replace(/’/g, "'");
    if (w.length < settings.minWordLength) continue;
    if (/^\d+$/.test(w)) continue; // skip pure numbers
    if (stopwords.has(w)) continue;
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return counts;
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

// ---------- results view ----------

class WordFrequencyView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.results = [];       // [{word, count}]
    this.folderPath = null;
    this.fileCount = 0;
    this.totalWords = 0;
    this.filter = '';
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Folder word frequency'; }
  getIcon() { return 'bar-chart-horizontal'; }

  setResults(folderPath, results, fileCount, totalWords) {
    this.folderPath = folderPath;
    this.results = results;
    this.fileCount = fileCount;
    this.totalWords = totalWords;
    this.render();
  }

  async onOpen() { this.render(); }

  render() {
    const container = this.contentEl;
    container.empty();
    container.addClass('fwf-container');

    const header = container.createDiv({ cls: 'fwf-header' });
    const btn = header.createEl('button', { text: 'Analyze a folder…', cls: 'fwf-analyze-btn' });
    btn.addEventListener('click', () => this.plugin.pickFolderAndAnalyze());

    if (!this.folderPath) {
      container.createDiv({ cls: 'fwf-empty', text: 'No folder analyzed yet. Click the button above or run the "Analyze folder word frequency" command.' });
      return;
    }

    header.createDiv({
      cls: 'fwf-meta',
      text: `${this.folderPath === '/' ? 'Entire vault' : this.folderPath} — ${this.fileCount} notes, ${this.totalWords.toLocaleString()} counted words`
    });

    const filterEl = container.createEl('input', {
      type: 'text',
      placeholder: 'Filter words…',
      cls: 'fwf-filter'
    });
    filterEl.value = this.filter;
    filterEl.addEventListener('input', () => {
      this.filter = filterEl.value.toLowerCase();
      this.renderBars(chartEl);
    });

    const chartEl = container.createDiv({ cls: 'fwf-chart' });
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

      row.setAttr('aria-label', `Search vault for "${word}"`);
      row.addEventListener('click', () => {
        // open global search for the word
        const search = this.app.internalPlugins.getPluginById('global-search');
        if (search && search.instance) {
          search.instance.openGlobalSearch(word);
        }
      });
    }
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

    new Setting(containerEl)
      .setName('Number of words to show')
      .setDesc('How many of the top words appear in the chart.')
      .addSlider(s => s
        .setLimits(10, 200, 5)
        .setValue(this.plugin.settings.topN)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.topN = v;
          await this.plugin.saveSettings();
          this.plugin.refreshView();
        }));

    new Setting(containerEl)
      .setName('Minimum word length')
      .setDesc('Ignore words shorter than this.')
      .addSlider(s => s
        .setLimits(1, 10, 1)
        .setValue(this.plugin.settings.minWordLength)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.minWordLength = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Include subfolders')
      .setDesc('Also scan notes inside subfolders of the chosen folder.')
      .addToggle(t => t
        .setValue(this.plugin.settings.includeSubfolders)
        .onChange(async (v) => {
          this.plugin.settings.includeSubfolders = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Strip code blocks')
      .addToggle(t => t
        .setValue(this.plugin.settings.stripCodeBlocks)
        .onChange(async (v) => {
          this.plugin.settings.stripCodeBlocks = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Strip links and URLs')
      .setDesc('Removes URLs and link syntax but keeps the display text of links.')
      .addToggle(t => t
        .setValue(this.plugin.settings.stripLinksUrls)
        .onChange(async (v) => {
          this.plugin.settings.stripLinksUrls = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Extra words to ignore')
      .setDesc('Comma-separated. Added on top of the built-in common-word list (the, and, of, …).')
      .addTextArea(t => t
        .setPlaceholder('e.g. really, thing, stuff')
        .setValue(this.plugin.settings.extraStopwords)
        .onChange(async (v) => {
          this.plugin.settings.extraStopwords = v;
          await this.plugin.saveSettings();
        }));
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

    // right-click a folder in the file explorer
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
        if (child instanceof TFile && child.extension === 'md') {
          files.push(child);
        } else if (child instanceof TFolder && this.settings.includeSubfolders) {
          walk(child);
        }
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

    try {
      for (const file of files) {
        const raw = await this.app.vault.cachedRead(file);
        const cleaned = cleanMarkdown(raw, this.settings);
        const counts = countWords(cleaned, this.settings, stopwords);
        for (const [w, c] of counts) {
          totals.set(w, (totals.get(w) || 0) + c);
          totalWords += c;
        }
      }
    } finally {
      notice.hide();
    }

    const results = [...totals.entries()]
      .map(([word, count]) => ({ word, count }))
      .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));

    const view = await this.activateView();
    view.setResults(folder.path, results, files.length, totalWords);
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
    if (leaf && leaf.view instanceof WordFrequencyView) leaf.view.render();
  }
}

module.exports = FolderWordFrequencyPlugin;
