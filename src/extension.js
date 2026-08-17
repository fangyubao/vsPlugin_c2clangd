'use strict';

const vscode = require('vscode');
const { importStm32CubeProject } = require('./stm32cube-importer');
const { createMakefileProjectSupport } = require('./makefile-project');

const SUPPORTED = new Set(['c', 'cpp', 'cuda-cpp', 'objective-c', 'objective-cpp', 'python']);
const SYMBOL_KIND = Object.fromEntries(
  Object.entries(vscode.SymbolKind).filter(([, value]) => typeof value === 'number').map(([key, value]) => [value, key])
);

class NavNode extends vscode.TreeItem {
  constructor(label, options = {}) {
    super(label, options.collapsibleState ?? vscode.TreeItemCollapsibleState.None);
    this.children = options.children;
    this.location = options.location;
    this.description = options.description;
    this.tooltip = options.tooltip || label;
    this.iconPath = options.icon ? new vscode.ThemeIcon(options.icon) : undefined;
    this.contextValue = options.contextValue || (this.location ? 'sourceLocation' : 'group');
    if (this.location) {
      this.command = {
        command: 'insightNavigator.goTo',
        title: 'Go to source',
        arguments: [this.location]
      };
    }
  }
}

class NavProvider {
  constructor(model, section) {
    this.model = model;
    this.section = section;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }
  refresh() { this.emitter.fire(); }
  getTreeItem(item) { return item; }
  async getChildren(item) {
    if (item?.children) return typeof item.children === 'function' ? item.children() : item.children;
    return this.model.nodes(this.section);
  }
}

class DependencyPanel {
  constructor(model, context) {
    this.model = model;
    this.context = context;
    this.panel = undefined;
  }

  show() {
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'insightNavigator.graph',
        'Dependency Map',
        vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      this.panel.onDidDispose(() => { this.panel = undefined; }, null, this.context.subscriptions);
      this.panel.webview.onDidReceiveMessage(message => {
        if (message?.type === 'goTo') this.model.goToRef(message.ref);
      }, null, this.context.subscriptions);
    }
    this.render();
    this.panel.reveal(vscode.ViewColumn.Beside, true);
  }

  render() {
    if (this.panel) this.panel.webview.html = graphHtml(this.model.snapshot());
  }
}

class NavigationModel {
  constructor() {
    this.editor = undefined;
    this.document = undefined;
    this.position = undefined;
    this.symbol = undefined;
    this.callItem = undefined;
    this.outline = [];
    this.analysis = emptyAnalysis();
    this.outgoingCalls = [];
    this.incomingCalls = [];
    this.refs = new Map();
    this.pinned = false;
    this.generation = 0;
  }

  async update(editor, position, force = false) {
    if (!editor || !SUPPORTED.has(editor.document.languageId)) return false;
    if (this.pinned && !force) return false;
    const generation = ++this.generation;
    const document = editor.document;
    const symbols = await safeCommand('vscode.executeDocumentSymbolProvider', document.uri) || [];
    if (generation !== this.generation) return false;
    const flat = flattenSymbols(symbols);
    const selected = smallestContaining(flat, position) || wordFallback(document, position);
    const callItems = await safeCommand('vscode.prepareCallHierarchy', document.uri, getSelectionRange(selected)?.start || position) || [];
    if (generation !== this.generation) return false;

    this.editor = editor;
    this.document = document;
    this.position = position;
    this.symbol = selected;
    this.callItem = callItems[0];
    this.outline = symbols;
    this.analysis = analyzeText(document, selected);
    this.outgoingCalls = this.callItem ? await safeCommand('vscode.provideOutgoingCalls', this.callItem) || [] : [];
    this.incomingCalls = this.callItem ? await safeCommand('vscode.provideIncomingCalls', this.callItem) || [] : [];
    return generation === this.generation;
  }

  async nodes(section) {
    if (!this.document) return [new NavNode('Open a C, C++ or Python file', { icon: 'info' })];
    if (section === 'symbol') return this.symbolNodes();
    if (section === 'callers') return this.callerNodes();
    return this.dependencyNodes();
  }

  symbolNodes() {
    const current = this.symbol;
    const location = current ? symbolLocation(this.document.uri, current) : undefined;
    const currentNode = new NavNode(current?.name || basename(this.document.uri), {
      description: current ? kindName(current.kind) : this.document.languageId,
      icon: symbolIcon(current?.kind),
      location
    });
    const outlineChildren = this.outline.map(s => symbolTreeNode(getSymbolUri(this.document.uri, s), s));
    return [
      new NavNode(this.pinned ? 'Pinned symbol' : 'Following cursor', { icon: this.pinned ? 'pinned' : 'eye' }),
      currentNode,
      new NavNode(`File outline (${outlineChildren.length})`, {
        icon: 'list-tree',
        collapsibleState: outlineChildren.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        children: outlineChildren
      })
    ];
  }

  async callerNodes() {
    if (!this.callItem) return [new NavNode('Call hierarchy unavailable for this symbol', { icon: 'info' })];
    const nodes = await loadIncoming(this.callItem, 0, new Set());
    return nodes.length ? nodes : [new NavNode('No incoming callers found', { icon: 'info' })];
  }

  dependencyNodes() {
    const includeLocalVariables = vscode.workspace.getConfiguration('insightNavigator').get('includeLocalVariables', true);
    const result = [];
    const outgoing = this.outgoingCalls.length
      ? this.outgoingCalls.map(outgoingNode)
      : this.analysis.calls.map(x => textDependencyNode(x, this.document, 'symbol-function'));
    result.push(groupNode('Called functions', 'call-outgoing', outgoing));
    result.push(groupNode('Variable reads', 'symbol-variable', this.analysis.variableReads.map(x => textDependencyNode(x, this.document, 'symbol-variable'))));
    if (includeLocalVariables) {
      result.push(groupNode('Variable declarations / writes', 'symbol-field', this.analysis.variableWrites.map(x => textDependencyNode(x, this.document, 'symbol-field'))));
    }
    result.push(groupNode('Macros / constants', 'symbol-constant', this.analysis.macros.map(x => textDependencyNode(x, this.document, 'symbol-constant'))));
    result.push(groupNode('Types / classes', 'symbol-class', this.analysis.types.map(x => textDependencyNode(x, this.document, 'symbol-class'))));
    return result;
  }

  snapshot() {
    this.refs = new Map();
    const addRef = location => {
      if (!location) return '';
      const id = `r${this.refs.size + 1}`;
      this.refs.set(id, location);
      return id;
    };
    const symbolLocationRef = this.symbol ? addRef(symbolLocation(this.document.uri, this.symbol)) : '';
    const outgoing = this.outgoingCalls.length
      ? this.outgoingCalls.map(call => ({ name: call.to.name, source: basename(call.to.uri), ref: addRef(new vscode.Location(call.to.uri, call.to.selectionRange)) }))
      : this.analysis.calls.map(item => itemSnapshot(item, this.document, addRef));
    return {
      symbol: this.symbol?.name || basename(this.document?.uri),
      symbolKind: this.symbol ? kindName(this.symbol.kind) : this.document?.languageId,
      symbolRef: symbolLocationRef,
      file: this.document ? this.document.fileName : '',
      pinned: this.pinned,
      incoming: this.incomingCalls.map(call => ({ name: call.from.name, source: basename(call.from.uri), ref: addRef(new vscode.Location(call.from.uri, call.from.selectionRange)) })),
      sections: [
        { title: 'Called functions', icon: '->', items: outgoing },
        { title: 'Variable reads', icon: 'R', items: this.analysis.variableReads.map(item => itemSnapshot(item, this.document, addRef)) },
        { title: 'Variable declarations / writes', icon: 'W', items: this.analysis.variableWrites.map(item => itemSnapshot(item, this.document, addRef)) },
        { title: 'Macros / constants', icon: '#', items: this.analysis.macros.map(item => itemSnapshot(item, this.document, addRef)) },
        { title: 'Types / classes', icon: 'T', items: this.analysis.types.map(item => itemSnapshot(item, this.document, addRef)) }
      ]
    };
  }

  async goToRef(ref) {
    const location = this.refs.get(ref);
    if (!location) return;
    await goToLocation(location);
  }
}

function emptyAnalysis() {
  return { calls: [], variableReads: [], variableWrites: [], macros: [], types: [] };
}

function flattenSymbols(symbols, output = []) {
  for (const symbol of symbols) {
    output.push(symbol);
    if (symbol.children) flattenSymbols(symbol.children, output);
  }
  return output;
}

function smallestContaining(symbols, position) {
  return symbols
    .filter(s => getSymbolRange(s)?.contains(position))
    .sort((a, b) => rangeSize(getSymbolRange(a)) - rangeSize(getSymbolRange(b)))[0];
}

function getSymbolRange(symbol) {
  return symbol?.range || symbol?.location?.range;
}

function getSelectionRange(symbol) {
  return symbol?.selectionRange || symbol?.location?.range || symbol?.range;
}

function getSymbolUri(defaultUri, symbol) {
  return symbol?.location?.uri || defaultUri;
}

function rangeSize(range) {
  if (!range) return Number.MAX_SAFE_INTEGER;
  return (range.end.line - range.start.line) * 100000 + range.end.character - range.start.character;
}

function wordFallback(document, position) {
  const range = document.getWordRangeAtPosition(position);
  if (!range) return undefined;
  return { name: document.getText(range), kind: vscode.SymbolKind.Variable, range, selectionRange: range };
}

function analyzeText(document, symbol) {
  const endLine = Math.max(0, document.lineCount - 1);
  const fullRange = new vscode.Range(0, 0, endLine, document.lineAt(endLine).text.length);
  const range = getSymbolRange(symbol) || fullRange;
  const text = stripCommentsAndStrings(document.getText(range), document.languageId);
  const offsetBase = document.offsetAt(range.start);
  const language = document.languageId;
  const calls = matches(text, language === 'python' ? /\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/g : /\b([A-Za-z_]\w*)\s*\(/g, offsetBase)
    .filter(x => !CONTROL_WORDS.has(lastNamePart(x.name)));
  const variableWrites = language === 'python'
    ? matches(text, /\b([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/g, offsetBase)
    : matches(text, /\b(?:const\s+)?(?:volatile\s+)?(?:static\s+)?(?:unsigned\s+|signed\s+)?(?:char|short|int|long|float|double|bool|void|size_t|uint\d+_t|int\d+_t|auto|[A-Za-z_]\w*_t)\s*\*?\s*([A-Za-z_]\w*)/g, offsetBase);
  const variableReads = collectVariableReads(text, offsetBase, calls, variableWrites, language);
  const macros = language === 'python'
    ? matches(text, /\b([A-Z][A-Z0-9_]{2,})\b/g, offsetBase)
    : matches(text, /\b([A-Z_][A-Z0-9_]{2,})\b/g, offsetBase);
  const types = language === 'python'
    ? matches(text, /\b(?:class\s+|isinstance\s*\([^,]+,\s*)([A-Za-z_]\w*)/g, offsetBase)
    : matches(text, /\b(?:struct|class|enum|union|typedef)\s+([A-Za-z_]\w*)/g, offsetBase);
  return {
    calls: unique(calls),
    variableReads: unique(variableReads),
    variableWrites: unique(variableWrites),
    macros: unique(macros),
    types: unique(types)
  };
}

const CONTROL_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'sizeof', 'catch', 'defined', 'elif', 'else', 'do',
  'class', 'struct', 'enum', 'typedef', 'def', 'lambda', 'print', 'with', 'except'
]);

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'double', 'else', 'enum', 'extern',
  'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'return', 'short', 'signed',
  'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  'bool', 'true', 'false', 'NULL', 'nullptr'
]);

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
  'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  'self', 'cls'
]);

function collectVariableReads(text, offsetBase, calls, writes, language) {
  const keywords = language === 'python' ? PY_KEYWORDS : C_KEYWORDS;
  const blocked = new Set([
    ...calls.map(x => lastNamePart(x.name)),
    ...writes.map(x => x.name),
    ...CONTROL_WORDS,
    ...keywords
  ]);
  return matches(text, /\b([A-Za-z_]\w*)\b/g, offsetBase)
    .filter(item => !blocked.has(item.name))
    .filter(item => !/^[A-Z_][A-Z0-9_]{2,}$/.test(item.name))
    .filter(item => !isProbablyMemberAccess(text, item.offset - offsetBase));
}

function isProbablyMemberAccess(text, index) {
  const before = text.slice(Math.max(0, index - 2), index);
  return before.endsWith('.') || before.endsWith('->');
}

function stripCommentsAndStrings(text, language) {
  if (language === 'python') {
    return text
      .replace(/("""|''')[\s\S]*?\1/g, m => ' '.repeat(m.length))
      .replace(/#.*$/gm, m => ' '.repeat(m.length))
      .replace(/(["'])(?:\\.|(?!\1)[^\\\r\n])*\1/g, m => ' '.repeat(m.length));
  }
  return text
    .replace(/\/\*[\s\S]*?\*\//g, m => ' '.repeat(m.length))
    .replace(/\/\/.*$/gm, m => ' '.repeat(m.length))
    .replace(/(["'])(?:\\.|(?!\1)[^\\\r\n])*\1/g, m => ' '.repeat(m.length));
}

function matches(text, regex, offsetBase) {
  const result = [];
  for (const match of text.matchAll(regex)) {
    const name = match[1];
    const relative = match.index + match[0].indexOf(name);
    result.push({ name, offset: offsetBase + relative });
  }
  return result;
}

function unique(items) {
  const seen = new Set();
  return items.filter(item => !seen.has(item.name) && seen.add(item.name));
}

function lastNamePart(name) {
  return name.split('.').pop();
}

function textDependencyNode(item, document, icon) {
  const start = document.positionAt(item.offset);
  return new NavNode(item.name, {
    icon,
    location: new vscode.Location(document.uri, new vscode.Range(start, start.translate(0, item.name.length)))
  });
}

function itemSnapshot(item, document, addRef) {
  const start = document.positionAt(item.offset);
  return {
    name: item.name,
    source: `${basename(document.uri)}:${start.line + 1}`,
    ref: addRef(new vscode.Location(document.uri, new vscode.Range(start, start.translate(0, item.name.length))))
  };
}

function groupNode(label, icon, children) {
  return new NavNode(`${label} (${children.length})`, {
    icon,
    collapsibleState: children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    children: children.length ? children : undefined
  });
}

function outgoingNode(call) {
  return new NavNode(call.to.name, {
    description: basename(call.to.uri),
    icon: 'call-outgoing',
    location: new vscode.Location(call.to.uri, call.to.selectionRange)
  });
}

async function loadIncoming(item, depth, path) {
  const configDepth = vscode.workspace.getConfiguration('insightNavigator').get('maxCallDepth', 4);
  const key = `${item.uri}:${item.selectionRange.start.line}:${item.name}`;
  if (path.has(key)) return [new NavNode(`${item.name} (recursive)`, { icon: 'sync' })];
  const calls = await safeCommand('vscode.provideIncomingCalls', item) || [];
  return calls.map(call => {
    const nextPath = new Set(path);
    nextPath.add(key);
    const expandable = depth + 1 < configDepth;
    return new NavNode(call.from.name, {
      description: basename(call.from.uri),
      icon: 'call-incoming',
      location: new vscode.Location(call.from.uri, call.from.selectionRange),
      collapsibleState: expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      children: expandable ? () => loadIncoming(call.from, depth + 1, nextPath) : undefined
    });
  });
}

function symbolTreeNode(uri, symbol) {
  const children = symbol.children?.map(s => symbolTreeNode(getSymbolUri(uri, s), s));
  return new NavNode(symbol.name, {
    description: kindName(symbol.kind),
    icon: symbolIcon(symbol.kind),
    location: symbolLocation(getSymbolUri(uri, symbol), symbol),
    collapsibleState: children?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    children
  });
}

function symbolLocation(uri, symbol) {
  return new vscode.Location(getSymbolUri(uri, symbol), getSelectionRange(symbol) || getSymbolRange(symbol));
}

function kindName(kind) { return SYMBOL_KIND[kind] || 'Symbol'; }

function symbolIcon(kind) {
  const names = {
    [vscode.SymbolKind.File]: 'symbol-file',
    [vscode.SymbolKind.Module]: 'symbol-module',
    [vscode.SymbolKind.Namespace]: 'symbol-namespace',
    [vscode.SymbolKind.Class]: 'symbol-class',
    [vscode.SymbolKind.Method]: 'symbol-method',
    [vscode.SymbolKind.Function]: 'symbol-function',
    [vscode.SymbolKind.Variable]: 'symbol-variable',
    [vscode.SymbolKind.Constant]: 'symbol-constant',
    [vscode.SymbolKind.Struct]: 'symbol-struct',
    [vscode.SymbolKind.Enum]: 'symbol-enum',
    [vscode.SymbolKind.Interface]: 'symbol-interface'
  };
  return names[kind] || 'symbol-misc';
}

function basename(uri) {
  if (!uri) return '';
  return (uri.fsPath || uri.path || '').split(/[\\/]/).pop();
}

async function safeCommand(command, ...args) {
  try { return await vscode.commands.executeCommand(command, ...args); }
  catch { return undefined; }
}

async function goToLocation(location) {
  const doc = await vscode.workspace.openTextDocument(location.uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  editor.selection = new vscode.Selection(location.range.start, location.range.start);
  editor.revealRange(location.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function nonce() {
  return Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function graphHtml(snapshot) {
  const n = nonce();
  const sections = snapshot.sections.map(section => sectionHtml(section)).join('');
  const incoming = sectionHtml({ title: 'Incoming callers', icon: '<-', items: snapshot.incoming });
  return `<!doctype html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${n}';">
  <style>
    body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:18px;margin:0}
    .top{display:grid;grid-template-columns:minmax(220px,420px) 1fr;gap:14px;align-items:stretch}
    .root{border:1px solid var(--vscode-focusBorder);background:var(--vscode-editor-inactiveSelectionBackground);border-radius:6px;padding:14px;cursor:pointer}
    .root h1{font-size:18px;line-height:1.25;margin:0 0 8px;word-break:break-word}.meta{opacity:.75;font-size:12px;word-break:break-all}
    .summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}.stat{border:1px solid var(--vscode-panel-border);border-radius:6px;padding:10px;background:var(--vscode-sideBar-background)}.stat b{display:block;font-size:18px}.stat span{opacity:.7;font-size:12px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-top:14px}
    section{background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:6px;min-height:90px;overflow:hidden}
    h2{font-size:13px;margin:0;padding:9px 10px;border-bottom:1px solid var(--vscode-panel-border);display:flex;justify-content:space-between;gap:8px}
    h2 small{opacity:.6;font-weight:400}.node{display:grid;grid-template-columns:24px 1fr;gap:7px;padding:7px 9px;border-bottom:1px solid color-mix(in srgb,var(--vscode-panel-border) 65%,transparent);cursor:pointer}
    .node:hover{background:var(--vscode-list-hoverBackground)}.badge{font-size:11px;text-align:center;border-radius:4px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:1px 0;margin-top:1px}
    .name{word-break:break-word}.source{opacity:.58;font-size:11px;margin-top:2px;word-break:break-all}.empty{opacity:.55;font-style:italic;padding:10px}
    @media (max-width:760px){.top{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <div class="top">
    <div class="root" data-ref="${escapeHtml(snapshot.symbolRef)}">
      <h1>${escapeHtml(snapshot.symbol || 'No symbol')}</h1>
      <div class="meta">${escapeHtml(snapshot.symbolKind || '')} · ${escapeHtml(snapshot.pinned ? 'Pinned' : 'Following cursor')}</div>
      <div class="meta">${escapeHtml(snapshot.file || '')}</div>
    </div>
    <div class="summary">
      ${snapshot.sections.map(s => `<div class="stat"><b>${s.items.length}</b><span>${escapeHtml(s.title)}</span></div>`).join('')}
      <div class="stat"><b>${snapshot.incoming.length}</b><span>Incoming callers</span></div>
    </div>
  </div>
  <div class="grid">${incoming}${sections}</div>
  <script nonce="${n}">
    const vscode = acquireVsCodeApi();
    document.addEventListener('click', event => {
      const node = event.target.closest('[data-ref]');
      if (node && node.dataset.ref) vscode.postMessage({ type: 'goTo', ref: node.dataset.ref });
    });
  </script>
</body>
</html>`;
}

function sectionHtml(section) {
  const items = section.items.map(item => `
    <div class="node" data-ref="${escapeHtml(item.ref)}">
      <span class="badge">${escapeHtml(section.icon)}</span>
      <span><span class="name">${escapeHtml(item.name)}</span><span class="source">${escapeHtml(item.source || '')}</span></span>
    </div>`).join('');
  return `<section><h2><span>${escapeHtml(section.title)}</span><small>${section.items.length}</small></h2>${items || '<div class="empty">None detected</div>'}</section>`;
}

function activate(context) {
  context.subscriptions.push(createMakefileProjectSupport(vscode, context));
  const model = new NavigationModel();
  const graph = new DependencyPanel(model, context);
  const providers = ['symbol', 'callers', 'dependencies'].map(section => new NavProvider(model, section));
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('insightNavigator.symbol', providers[0]),
    vscode.window.registerTreeDataProvider('insightNavigator.callers', providers[1]),
    vscode.window.registerTreeDataProvider('insightNavigator.dependencies', providers[2])
  );

  let timer;
  const refresh = async (force = false) => {
    clearTimeout(timer);
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const delay = force ? 0 : vscode.workspace.getConfiguration('insightNavigator').get('followDelay', 180);
    timer = setTimeout(async () => {
      if (await model.update(editor, editor.selection.active, force)) {
        providers.forEach(p => p.refresh());
        graph.render();
      }
    }, delay);
  };

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection(() => refresh()),
    vscode.window.onDidChangeActiveTextEditor(() => refresh(true)),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document === vscode.window.activeTextEditor?.document) refresh();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('insightNavigator')) refresh(true);
    }),
    vscode.commands.registerCommand('insightNavigator.refresh', () => refresh(true)),
    vscode.commands.registerCommand('insightNavigator.pin', () => { model.pinned = true; providers.forEach(p => p.refresh()); graph.render(); }),
    vscode.commands.registerCommand('insightNavigator.unpin', () => { model.pinned = false; refresh(true); }),
    vscode.commands.registerCommand('insightNavigator.goTo', goToLocation),
    vscode.commands.registerCommand('insightNavigator.openGraph', () => graph.show())
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('keil2clangd.importStm32CubeProject', async () => {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const selected = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: workspaceRoot ? vscode.Uri.file(workspaceRoot) : undefined,
        openLabel: '导入 STM32CubeIDE 工程',
        title: '选择 STM32CubeIDE 工程目录'
      });
      if (!selected?.[0]) return;

      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: '正在导入 STM32CubeIDE 工程…'
      }, async () => {
        try {
          const result = importStm32CubeProject(selected[0].fsPath);
          const message = `导入完成：${result.projects.length} 个子工程，${result.sourceFiles} 个源文件，${result.includePaths.length} 个头文件目录。`;
          const action = await vscode.window.showInformationMessage(message, '安装 clangd', '打开工程');
          if (action === '安装 clangd') {
            await vscode.commands.executeCommand('workbench.extensions.installExtension', 'llvm-vs-code-extensions.vscode-clangd');
            vscode.window.showInformationMessage('clangd 已请求安装。安装完成后请执行“clangd: Restart language server”。');
          } else if (action === '打开工程') {
            await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(selected[0].fsPath), false);
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          vscode.window.showErrorMessage(`STM32CubeIDE 工程导入失败：${detail}`);
        }
      });
    })
  );
  refresh(true);
}

function deactivate() {}

module.exports = { activate, deactivate };
