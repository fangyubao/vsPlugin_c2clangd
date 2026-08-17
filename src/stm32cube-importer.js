'use strict';

const fs = require('fs');
const path = require('path');

const SOURCE_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx', '.s', '.S', '.asm']);
const SKIP_DIRS = new Set(['.git', '.settings', '.vscode', 'build', 'Binary', 'Debug', 'Release']);

function importStm32CubeProject(sourceRoot, options = {}) {
  const root = path.resolve(sourceRoot);
  const context = discoverProject(root);
  const files = collectSourceFiles(context);
  const entries = [];
  const byPath = new Set();

  for (const file of files) {
    const project = chooseProjectForFile(file, context.projects);
    if (!project) continue;
    const key = path.normalize(file).toLowerCase();
    if (byPath.has(key)) continue;
    byPath.add(key);
    entries.push(makeCompileEntry(file, project, context.root));
  }

  entries.sort((a, b) => a.file.localeCompare(b.file));
  const includePaths = unique(context.projects.flatMap(project => project.includes));
  const defines = unique(context.projects.flatMap(project => project.defines));
  const generated = {
    root: context.root,
    eclipseRoot: context.eclipseRoot,
    ioc: context.ioc,
    projects: context.projects.map(project => ({
      name: project.name,
      directory: project.directory,
      configuration: project.configurationName,
      includePaths: project.includes,
      defines: project.defines,
      linkedFiles: project.linkedFiles.length
    })),
    sourceFiles: entries.length,
    includePaths,
    defines,
    compileCommands: entries
  };

  if (options.write !== false) writeGeneratedFiles(context.root, generated, options);
  return generated;
}

function discoverProject(selectedRoot) {
  const root = findProjectRoot(selectedRoot);
  const eclipseRoot = fs.existsSync(path.join(root, 'STM32CubeIDE', '.project'))
    ? path.join(root, 'STM32CubeIDE')
    : root;
  const descriptors = [];

  if (fileExists(path.join(eclipseRoot, '.cproject'))) descriptors.push(eclipseRoot);
  for (const name of safeReadDir(eclipseRoot)) {
    const candidate = path.join(eclipseRoot, name);
    if (directoryExists(candidate) && fileExists(path.join(candidate, '.cproject'))) descriptors.push(candidate);
  }

  if (!descriptors.length) {
    throw new Error('没有找到 .cproject。请选择包含 STM32CubeIDE/.project 或 .cproject 的工程目录。');
  }

  const projects = descriptors.map(directory => readEclipseProject(directory, root));
  const ioc = findFirstFile(root, file => file.toLowerCase().endsWith('.ioc'));
  return { root, eclipseRoot, ioc, projects };
}

function findProjectRoot(selectedRoot) {
  if (fileExists(path.join(selectedRoot, '.ioc')) || fileExists(path.join(selectedRoot, '.mxproject'))) return selectedRoot;
  if (fileExists(path.join(selectedRoot, '.project')) || fileExists(path.join(selectedRoot, '.cproject'))) return selectedRoot;
  const child = safeReadDir(selectedRoot).find(name => fileExists(path.join(selectedRoot, name, '.project')));
  return child ? path.join(selectedRoot, child) : selectedRoot;
}

function readEclipseProject(directory, workspaceRoot) {
  const projectXml = readText(path.join(directory, '.project'));
  const cprojectXml = readText(path.join(directory, '.cproject'));
  const name = xmlTag(projectXml, 'name') || path.basename(directory);
  const configuration = selectConfiguration(cprojectXml);
  const links = parseLinkedResources(projectXml, directory);
  const includes = parseOptionValues(configuration, 'includepaths')
    .map(value => resolveProjectValue(value, directory, links, workspaceRoot))
    .filter(directoryExists)
    .map(normalizePath);
  const defines = parseOptionValues(configuration, 'definedsymbols')
    .map(unescapeXml)
    .map(value => value.trim())
    .filter(Boolean);
  const linkerScripts = parseOptions(configuration, 'linker.option.script')
    .map(option => resolveProjectValue(option.value, directory, links, workspaceRoot))
    .filter(fileExists)
    .map(normalizePath);

  return {
    name,
    directory,
    configurationName: xmlAttribute(configuration, 'name') || 'Debug',
    configuration,
    includes: unique(includes),
    defines: unique(defines),
    links,
    linkedFiles: links.flatMap(link => expandLink(link)).filter(Boolean),
    linkerScripts,
    sourceHints: sourceHintsForProject(name, workspaceRoot)
  };
}

function selectConfiguration(cprojectXml) {
  const configurations = extractElements(cprojectXml, 'configuration');
  return configurations.find(block => /^debug$/i.test(xmlAttribute(block, 'name') || ''))
    || configurations[0]
    || cprojectXml;
}

function parseOptions(xml, suffix) {
  const result = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.toLowerCase().indexOf('<option', cursor);
    if (start < 0) break;
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) break;
    const openTag = xml.slice(start, openEnd + 1);
    if (/\/\s*>$/.test(openTag)) {
      cursor = openEnd + 1;
      continue;
    }
    const end = xml.indexOf('</option>', start);
    if (end < 0) break;
    const block = xml.slice(start, end + '</option>'.length);
    const header = openTag;
    const value = xmlAttribute(header, 'superClass') || '';
    cursor = end + '</option>'.length;
    if (!value.toLowerCase().endsWith(suffix.toLowerCase())) continue;
    result.push({ block, value: xmlAttribute(header, 'value') || '' });
  }
  return result;
}

function parseOptionValues(xml, suffix) {
  return parseOptions(xml, suffix).flatMap(option => {
    const values = [...option.block.matchAll(/<listOptionValue\b[^>]*\bvalue="([^"]*)"[^>]*\/?>/gi)];
    return values.map(match => unescapeXml(match[1]));
  });
}

function parseLinkedResources(projectXml, projectDirectory) {
  const resources = [];
  const block = projectXml.match(/<linkedResources>([\s\S]*?)<\/linkedResources>/i)?.[1] || '';
  for (const linkXml of extractElements(block, 'link')) {
    const name = xmlTag(linkXml, 'name');
    const locationUri = xmlTag(linkXml, 'locationURI');
    const type = Number(xmlTag(linkXml, 'type') || 1);
    if (!name || !locationUri) continue;
    const location = resolveEclipseUri(locationUri, projectDirectory);
    resources.push({ name, location, type });
  }
  return resources;
}

function resolveEclipseUri(uri, projectDirectory) {
  const clean = unescapeXml(uri).replace(/\\/g, path.sep);
  const match = clean.match(/^PARENT-(\d+)-PROJECT_LOC[\\/](.*)$/i);
  if (match) {
    let base = projectDirectory;
    for (let i = 0; i < Number(match[1]); i += 1) base = path.dirname(base);
    return path.resolve(base, match[2]);
  }
  if (/^PROJECT_LOC[\\/]/i.test(clean)) return path.resolve(projectDirectory, clean.replace(/^PROJECT_LOC[\\/]*/i, ''));
  if (path.isAbsolute(clean)) return path.normalize(clean);
  return path.resolve(projectDirectory, clean);
}

function resolveProjectValue(rawValue, projectDirectory, links, workspaceRoot) {
  let value = unescapeXml(String(rawValue || '')).trim();
  value = value.replace(/^['"]|['"]$/g, '');
  value = value.replace(/\$\{workspace_loc:\/\$\{ProjName\}\//i, '').replace(/\}$/, '');
  value = value.replace(/\$\{workspace_loc:\/[^/]+\//i, '').replace(/\}$/, '');
  if (/^PARENT-\d+-PROJECT_LOC/i.test(value) || /^PROJECT_LOC/i.test(value)) {
    return resolveEclipseUri(value, projectDirectory);
  }
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
  const link = links
    .filter(item => normalized === item.name || normalized.startsWith(`${item.name}/`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (link) {
    const remainder = normalized.slice(link.name.length).replace(/^[/\\]/, '');
    return path.resolve(link.location, remainder);
  }
  if (path.isAbsolute(value)) return path.normalize(value);
  const fromBuild = path.resolve(projectDirectory, 'Debug', value);
  if (fileExists(fromBuild) || directoryExists(fromBuild)) return fromBuild;
  const fromProject = path.resolve(projectDirectory, value);
  if (fileExists(fromProject) || directoryExists(fromProject)) return fromProject;
  return path.resolve(workspaceRoot, value);
}

function collectSourceFiles(context) {
  const files = new Set();
  const addTree = directory => {
    for (const file of walk(directory)) files.add(file);
  };

  for (const project of context.projects) {
    addTree(project.directory);
    for (const file of project.linkedFiles) files.add(file);
  }

  // The N6 package keeps generated sources outside the Eclipse metadata folders.
  for (const name of ['Appli', 'FSBL', 'Model', 'Drivers', 'Secure_nsclib', 'Middleware', 'Middlewares']) {
    const directory = path.join(context.root, name);
    if (directoryExists(directory)) addTree(directory);
  }
  return [...files].filter(file => fileExists(file) && SOURCE_EXTENSIONS.has(path.extname(file))).map(normalizePath);
}

function expandLink(link) {
  if (fileExists(link.location)) return [link.location];
  if (!directoryExists(link.location)) return [];
  return walk(link.location);
}

function walk(directory) {
  const output = [];
  for (const name of safeReadDir(directory)) {
    if (SKIP_DIRS.has(name)) continue;
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.isDirectory()) output.push(...walk(file));
    else if (stat.isFile() && SOURCE_EXTENSIONS.has(path.extname(name))) output.push(file);
  }
  return output;
}

function chooseProjectForFile(file, projects) {
  const normalized = file.toLowerCase().replace(/\\/g, '/');
  const fsbl = projects.find(project => /fsbl/i.test(project.name));
  if (fsbl && /(^|\/)fsbl(\/|\\)/i.test(normalized)) return fsbl;
  const appli = projects.find(project => /appli|application/i.test(project.name));
  return appli || projects[0];
}

function makeCompileEntry(file, project, workspaceRoot) {
  const ext = path.extname(file);
  const args = ['clang', '-target', 'arm-none-eabi', '-mcpu=cortex-m55', '-mthumb', '-fsyntax-only', '-Wno-unknown-warning-option'];
  if (['.s', '.S', '.asm'].includes(ext)) args.push('-x', ext === '.asm' ? 'assembler' : 'assembler-with-cpp');
  for (const include of project.includes) args.push('-I', include);
  for (const define of project.defines) args.push(`-D${define}`);
  args.push(file);
  return { directory: workspaceRoot, file, arguments: args };
}

function writeGeneratedFiles(root, generated, options = {}) {
  const compileCommandsPath = path.join(root, 'compile_commands.json');
  const clangdPath = path.join(root, '.clangd');
  const manifestPath = path.join(root, '.stm32cubeide-import.json');
  const cCppPath = path.join(root, '.vscode', 'c_cpp_properties.json');
  const settingsPath = path.join(root, '.vscode', 'settings.json');
  ensureDirectory(path.dirname(cCppPath));

  safeWrite(compileCommandsPath, JSON.stringify(generated.compileCommands, null, 2) + '\n', options);
  safeWrite(clangdPath, clangdText(), options);
  safeWrite(manifestPath, JSON.stringify({
    generator: 'Keil2Clangd STM32CubeIDE importer',
    sourceRoot: generated.root,
    eclipseRoot: generated.eclipseRoot,
    ioc: generated.ioc,
    projects: generated.projects,
    sourceFiles: generated.sourceFiles,
    includePaths: generated.includePaths,
    defines: generated.defines
  }, null, 2) + '\n', options);

  const cCpp = readJson(cCppPath, { configurations: [], version: 4 });
  const configuration = {
    name: 'STM32CubeIDE Import',
    includePath: [...generated.includePaths, '${workspaceFolder}/**'],
    defines: generated.defines,
    cStandard: 'c11',
    cppStandard: 'c++17',
    intelliSenseMode: 'gcc-arm'
  };
  cCpp.configurations = (cCpp.configurations || []).filter(item => item.name !== configuration.name);
  cCpp.configurations.push(configuration);
  cCpp.version = 4;
  safeWrite(cCppPath, JSON.stringify(cCpp, null, 2) + '\n', options);

  const settings = readJson(settingsPath, {});
  settings['C_Cpp.default.compileCommands'] = '${workspaceFolder}/compile_commands.json';
  settings['clangd.arguments'] = ['--background-index', '--compile-commands-dir=${workspaceFolder}'];
  safeWrite(settingsPath, JSON.stringify(settings, null, 2) + '\n', options);
}

function clangdText() {
  return `CompileFlags:\n  CompilationDatabase: .\n  Add: [-ferror-limit=0]\nDiagnostics:\n  UnusedIncludes: None\nIndex:\n  Background: Build\n`;
}

function safeWrite(file, content, options) {
  if (options.dryRun) return;
  ensureDirectory(path.dirname(file));
  if (fileExists(file) && !options.noBackup) {
    const backup = `${file}.bak`;
    if (!fileExists(backup)) fs.copyFileSync(file, backup);
  }
  fs.writeFileSync(file, content, 'utf8');
}

function readJson(file, fallback) {
  if (!fileExists(file)) return fallback;
  try {
    const jsonc = readText(file)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(jsonc);
  } catch { return fallback; }
}

function sourceHintsForProject(name, root) {
  return /fsbl/i.test(name) ? [path.join(root, 'FSBL')] : [path.join(root, 'Appli'), path.join(root, 'Model')];
}

function extractElements(xml, tag) {
  const result = [];
  const regex = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
  for (const match of xml.matchAll(regex)) result.push(match[0]);
  return result;
}

function xmlTag(xml, tag) {
  return unescapeXml(xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1] || '').trim();
}

function xmlAttribute(xml, attribute) {
  return unescapeXml(xml.match(new RegExp(`\\b${attribute}="([^"]*)"`, 'i'))?.[1] || '');
}

function unescapeXml(value) {
  return String(value || '')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function findFirstFile(directory, predicate) {
  for (const name of safeReadDir(directory)) {
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.isFile() && predicate(file)) return file;
    if (stat.isDirectory() && !SKIP_DIRS.has(name)) {
      const found = findFirstFile(file, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

function safeReadDir(directory) {
  try { return fs.readdirSync(directory); } catch { return []; }
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true });
}

function fileExists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function directoryExists(directory) {
  try { return fs.statSync(directory).isDirectory(); } catch { return false; }
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function normalizePath(file) {
  return path.normalize(path.resolve(file));
}

function unique(values) {
  const seen = new Set();
  return values.filter(value => {
    const key = String(value).toLowerCase();
    if (!value || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

module.exports = { importStm32CubeProject, discoverProject, parseOptionValues, parseOptions, selectConfiguration };
