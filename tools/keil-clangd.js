#!/usr/bin/env node
'use strict';

const fs = require('fs');
const https = require('https');
const childProcess = require('child_process');
const os = require('os');
const path = require('path');

const VERSION = '0.2.0';
const SOURCE_EXT = new Set(['.c', '.cc', '.cpp', '.cxx', '.s', '.S', '.asm']);
const CLANGD_EXTENSION = 'llvm-vs-code-extensions.vscode-clangd';

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const uvprojx = findProject(options.project || process.cwd());
  const projectDir = path.dirname(uvprojx);
  const workspaceDir = options.workspace ? path.resolve(options.workspace) : path.dirname(projectDir);
  const xml = fs.readFileSync(uvprojx, 'utf8');
  const targets = parseTargets(xml, projectDir);
  const target = selectTarget(targets, options.target);
  const clangdDir = path.join(workspaceDir, '.clangd-keil');
  const compatHeader = path.join(clangdDir, 'keil_compat.h');
  if (!options.dryRun) {
    ensureDir(clangdDir);
    writeTextIfChanged(compatHeader, compatHeaderText());
  }
  const toolchain = await prepareToolchain(options, workspaceDir);
  const clangPath = options.clang || siblingClang(toolchain.clangdPath) || 'clang';

  const entries = buildCompileCommands(target, {
    projectDir,
    workspaceDir,
    clang: clangPath,
    compatHeader
  });
  const compileCommands = JSON.stringify(entries, null, 2) + '\n';
  const compileCommandsPath = path.join(workspaceDir, 'compile_commands.json');
  const clangdPath = path.join(workspaceDir, '.clangd');
  const vscodeSettingsPath = path.join(workspaceDir, '.vscode', 'settings.json');
  const vscodeExtensionsPath = path.join(workspaceDir, '.vscode', 'extensions.json');
  const summaryPath = path.join(clangdDir, 'summary.json');

  if (!options.dryRun) {
    writeWithBackup(compileCommandsPath, compileCommands);
    writeWithBackup(clangdPath, clangdConfigText());
    mergeVscodeSettings(vscodeSettingsPath, vscodeSettings(toolchain.clangdPath));
    mergeVscodeExtensions(vscodeExtensionsPath, vscodeExtensions());
    writeTextIfChanged(summaryPath, JSON.stringify({
      generator: `keil-clangd ${VERSION}`,
      project: uvprojx,
      workspace: workspaceDir,
      target: target.name,
      clangd: toolchain.clangdPath || null,
      vscodeExtension: toolchain.vscodeExtension,
      files: entries.length,
      defines: target.defines,
      includes: target.includes.map(p => normalizeSlash(path.resolve(projectDir, expandKeilVars(p))))
    }, null, 2) + '\n');
  }

  console.log(`keil-clangd ${VERSION}`);
  console.log(`project: ${uvprojx}`);
  console.log(`target: ${target.name}`);
  console.log(`workspace: ${workspaceDir}`);
  console.log(`clangd: ${toolchain.clangdPath || 'not found'}`);
  console.log(`vscode extension: ${toolchain.vscodeExtension}`);
  console.log(`source files: ${entries.length}`);
  console.log(`include paths: ${target.includes.length}`);
  if (options.dryRun) console.log('dry run: no files written');
  else {
    console.log(`wrote: ${compileCommandsPath}`);
    console.log(`wrote: ${clangdPath}`);
    console.log(`wrote: ${vscodeSettingsPath}`);
    console.log('next: reload VS Code or run "clangd: Restart language server"');
  }
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--project' || arg === '-p') options.project = argv[++i];
    else if (arg === '--target' || arg === '-t') options.target = argv[++i];
    else if (arg === '--workspace' || arg === '-w') options.workspace = argv[++i];
    else if (arg === '--clang') options.clang = argv[++i];
    else if (arg === '--clangd') options.clangd = argv[++i];
    else if (arg === '--download-dir') options.downloadDir = argv[++i];
    else if (arg === '--no-download') options.noDownload = true;
    else if (arg === '--no-vscode-extension') options.noVscodeExtension = true;
    else if (arg === '--setup-only') options.setupOnly = true;
    else if (!options.project) options.project = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`keil-clangd ${VERSION}

Usage:
  node tools/keil-clangd.js <folder-or-uvprojx>

Options:
  -p, --project <path>      Keil .uvprojx file or a folder containing one
  -t, --target <name>      Keil target name, defaults to the first target
  -w, --workspace <path>   Output folder for compile_commands.json, defaults to parent of MDK-ARM
      --clang <path>       Compiler name stored in compile_commands.json, defaults to clang
      --clangd <path>      Use a specific clangd executable
      --download-dir <dir> Download clangd here if it is missing
      --no-download        Do not download clangd automatically
      --no-vscode-extension
                            Do not install/recommend the VS Code clangd extension
      --dry-run            Parse and print summary without writing generated files
`);
}

async function prepareToolchain(options, workspaceDir) {
  const extensionState = options.noVscodeExtension || options.dryRun
    ? 'skipped'
    : installVscodeClangdExtension();
  let clangdPath = discoverClangd(options.clangd, workspaceDir);
  if (!clangdPath && !options.noDownload && !options.dryRun) {
    clangdPath = await downloadStandaloneClangd(options.downloadDir || defaultDownloadDir());
  }
  return { clangdPath, vscodeExtension: extensionState };
}

function installVscodeClangdExtension() {
  const code = findCodeCommand();
  if (!code) return 'code command not found';
  const installed = runText(code, ['--list-extensions']);
  if (installed.split(/\r?\n/).some(x => x.trim().toLowerCase() === CLANGD_EXTENSION.toLowerCase())) return 'installed';
  const result = runProcess(code, ['--install-extension', CLANGD_EXTENSION]);
  return result.status === 0 ? 'installed' : `install failed: ${(result.stderr || result.stdout || '').trim()}`;
}

function findCodeCommand() {
  if (process.platform !== 'win32') return findOnPath('code');
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe') : '',
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Microsoft VS Code', 'Code.exe') : '',
    findOnPath('Code.exe'),
    findOnPath('code.cmd')
  ].filter(Boolean);
  return candidates.find(file => fs.existsSync(file) && fs.statSync(file).isFile()) || '';
}

function discoverClangd(explicitPath, workspaceDir) {
  const candidates = [
    explicitPath,
    process.env.CLANGD_PATH,
    findOnPath(process.platform === 'win32' ? 'clangd.exe' : 'clangd'),
    ...knownClangdLocations(workspaceDir)
  ].filter(Boolean);
  return candidates.find(file => fs.existsSync(file) && fs.statSync(file).isFile()) || '';
}

function knownClangdLocations(workspaceDir) {
  const result = [];
  result.push(path.join(defaultDownloadDir(), 'bin', process.platform === 'win32' ? 'clangd.exe' : 'clangd'));
  if (process.env.APPDATA) {
    const vscodeStore = path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', CLANGD_EXTENSION, 'install');
    result.push(...findFiles(vscodeStore, process.platform === 'win32' ? 'clangd.exe' : 'clangd', 6));
  }
  if (process.env.LOCALAPPDATA) {
    const stm32Cube = path.join(process.env.LOCALAPPDATA, 'stm32cube', 'bundles');
    result.push(...findFiles(stm32Cube, process.platform === 'win32' ? 'clangd.exe' : 'clangd', 6));
  }
  if (workspaceDir) result.push(...findFiles(path.join(workspaceDir, '.clangd-keil'), process.platform === 'win32' ? 'clangd.exe' : 'clangd', 5));
  return result;
}

async function downloadStandaloneClangd(downloadDir) {
  if (process.platform !== 'win32') throw new Error('Automatic clangd download is currently implemented for Windows only. Install clangd and pass --clangd <path>.');
  ensureDir(downloadDir);
  const release = await githubJson('https://api.github.com/repos/clangd/clangd/releases/latest');
  const asset = release.assets.find(item => /clangd-windows.*\.zip$/i.test(item.name))
    || release.assets.find(item => /windows.*\.zip$/i.test(item.name));
  if (!asset) throw new Error('Could not find a Windows clangd zip asset in the latest clangd release');
  const zipPath = path.join(downloadDir, asset.name);
  if (!fs.existsSync(zipPath)) await downloadFile(asset.browser_download_url, zipPath);
  expandZip(zipPath, downloadDir);
  const clangd = findFiles(downloadDir, 'clangd.exe', 8)[0];
  if (!clangd) throw new Error(`Downloaded clangd, but clangd.exe was not found under ${downloadDir}`);
  return clangd;
}

function defaultDownloadDir() {
  return path.join(os.homedir(), '.k2cd', 'clangd');
}

function siblingClang(clangdPath) {
  if (!clangdPath) return '';
  const clang = path.join(path.dirname(clangdPath), process.platform === 'win32' ? 'clang.exe' : 'clang');
  return fs.existsSync(clang) ? clang : '';
}

function githubJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': `k2cd/${VERSION}`, Accept: 'application/vnd.github+json' } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        githubJson(response.headers.location).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`GitHub request failed: HTTP ${response.statusCode}`));
        response.resume();
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

function downloadFile(url, file) {
  return new Promise((resolve, reject) => {
    const target = fs.createWriteStream(file);
    https.get(url, { headers: { 'User-Agent': `k2cd/${VERSION}` } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        target.close();
        fs.rmSync(file, { force: true });
        downloadFile(response.headers.location, file).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        target.close();
        fs.rmSync(file, { force: true });
        reject(new Error(`Download failed: HTTP ${response.statusCode}`));
        return;
      }
      response.pipe(target);
      target.on('finish', () => target.close(resolve));
    }).on('error', error => {
      target.close();
      fs.rmSync(file, { force: true });
      reject(error);
    });
  });
}

function expandZip(zipPath, outDir) {
  const result = childProcess.spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-Command',
    `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(outDir)} -Force`
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Failed to extract clangd zip: ${(result.stderr || result.stdout || '').trim()}`);
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function findProject(input) {
  const resolved = path.resolve(input);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  const direct = listFiles(resolved).filter(f => f.toLowerCase().endsWith('.uvprojx'));
  if (direct.length) return direct[0];
  const nested = walk(resolved, 4).filter(f => f.toLowerCase().endsWith('.uvprojx'));
  if (!nested.length) throw new Error(`No .uvprojx found under ${resolved}`);
  nested.sort((a, b) => a.length - b.length);
  return nested[0];
}

function parseTargets(xml, projectDir) {
  const targetBlocks = blocks(xml, 'Target');
  const targets = targetBlocks.map(block => {
    const cads = firstBlock(block, 'Cads') || '';
    const armMisc = firstBlock(block, 'ArmAdsMisc') || '';
    const controls = firstBlock(cads, 'VariousControls') || '';
    return {
      name: text(block, 'TargetName') || 'Target',
      compiler: text(block, 'pCCUsed') || text(block, 'ToolsetName') || '',
      cpu: text(armMisc, 'AdsCpuType') || parseCpu(text(block, 'Cpu')),
      c99: text(cads, 'uC99') === '1',
      cpp: text(block, 'UseCPPCompiler') === '1',
      shortEnums: text(cads, 'EnumInt') !== '1',
      shortWchar: text(cads, 'vShortWch') === '1',
      misc: splitControls(text(controls, 'MiscControls')),
      defines: splitList(text(controls, 'Define')),
      undefines: splitList(text(controls, 'Undefine')),
      includes: splitPaths(text(controls, 'IncludePath')),
      files: parseFiles(block, projectDir)
    };
  }).filter(t => t.files.length);
  if (!targets.length) throw new Error('No build target with source files found in uvprojx');
  return targets;
}

function selectTarget(targets, name) {
  if (!name) return targets[0];
  const found = targets.find(t => t.name === name);
  if (!found) throw new Error(`Target not found: ${name}. Available: ${targets.map(t => t.name).join(', ')}`);
  return found;
}

function parseFiles(block, projectDir) {
  return blocks(block, 'File')
    .map(file => ({
      name: text(file, 'FileName'),
      type: text(file, 'FileType'),
      path: text(file, 'FilePath')
    }))
    .filter(file => file.path && SOURCE_EXT.has(path.extname(file.path)))
    .map(file => ({
      ...file,
      abs: path.resolve(projectDir, expandKeilVars(file.path))
    }))
    .filter(file => fs.existsSync(file.abs));
}

function buildCompileCommands(target, context) {
  const includeArgs = target.includes.flatMap(includePath => {
    const abs = path.resolve(context.projectDir, expandKeilVars(includePath));
    return fs.existsSync(abs) ? ['-I', normalizeSlash(abs)] : [];
  }).concat(discoverToolchainIncludes().flatMap(includePath => ['-isystem', normalizeSlash(includePath)]));
  const defineArgs = [
    '-D__KEIL_CLANGD__=1',
    ...target.defines.map(d => `-D${d}`)
  ];
  const undefArgs = target.undefines.map(d => `-U${d}`);
  const common = [
    context.clang,
    '--target=arm-none-eabi',
    ...cpuArgs(target.cpu),
    '-ffreestanding',
    '-fno-builtin',
    '-Wall',
    '-Wno-unknown-pragmas',
    '-Wno-pragma-pack',
    '-Wno-ignored-attributes',
    '-Wno-language-extension-token',
    '-include', normalizeSlash(context.compatHeader),
    ...languageArgs(target),
    ...defineArgs,
    ...undefArgs,
    ...includeArgs
  ];

  return target.files.map(file => {
    const args = [...common, '-c', normalizeSlash(file.abs)];
    return {
      directory: normalizeSlash(context.workspaceDir),
      file: normalizeSlash(file.abs),
      arguments: args
    };
  });
}

function languageArgs(target) {
  if (target.cpp) return ['-x', 'c++', '-std=c++14'];
  return ['-x', 'c', target.c99 ? '-std=c99' : '-std=c11'];
}

function cpuArgs(cpu) {
  const normalized = String(cpu || '').toLowerCase();
  if (normalized.includes('cortex-m0+')) return ['-mcpu=cortex-m0plus', '-mthumb'];
  if (normalized.includes('cortex-m0')) return ['-mcpu=cortex-m0', '-mthumb'];
  if (normalized.includes('cortex-m3')) return ['-mcpu=cortex-m3', '-mthumb'];
  if (normalized.includes('cortex-m4')) return ['-mcpu=cortex-m4', '-mthumb'];
  if (normalized.includes('cortex-m7')) return ['-mcpu=cortex-m7', '-mthumb'];
  if (normalized.includes('cortex-m23')) return ['-mcpu=cortex-m23', '-mthumb'];
  if (normalized.includes('cortex-m33')) return ['-mcpu=cortex-m33', '-mthumb'];
  return ['-mcpu=cortex-m3', '-mthumb'];
}

function parseCpu(cpuText) {
  const match = String(cpuText || '').match(/CPUTYPE\("([^"]+)"\)/);
  return match ? match[1] : '';
}

function clangdConfigText() {
  return `CompileFlags:
  CompilationDatabase: .
Diagnostics:
  UnusedIncludes: None
  MissingIncludes: Strict
Index:
  Background: Build
`;
}

function vscodeSettings(clangdPath) {
  const settings = {
    'files.associations': {
      '*.h': 'c',
      '*.s': 'arm',
      '*.S': 'arm'
    },
    'editor.quickSuggestions': {
      other: true,
      comments: false,
      strings: false
    },
    'editor.quickSuggestionsDelay': 80,
    'editor.suggestOnTriggerCharacters': true,
    'editor.wordBasedSuggestions': 'off',
    'editor.acceptSuggestionOnEnter': 'on',
    'clangd.arguments': [
      '--compile-commands-dir=${workspaceFolder}',
      '--background-index',
      '--completion-style=detailed',
      '--header-insertion=iwyu'
    ],
    'C_Cpp.intelliSenseEngine': 'disabled'
  };
  if (clangdPath) settings['clangd.path'] = clangdPath;
  return settings;
}

function vscodeExtensions() {
  return {
    recommendations: [
      'llvm-vs-code-extensions.vscode-clangd'
    ],
    unwantedRecommendations: [
      'ms-vscode.cpptools'
    ]
  };
}

function compatHeaderText() {
  return `#ifndef KEIL_CLANGD_COMPAT_H
#define KEIL_CLANGD_COMPAT_H

#ifndef __ASM
#define __ASM __asm
#endif
#ifndef __INLINE
#define __INLINE inline
#endif
#ifndef __STATIC_INLINE
#define __STATIC_INLINE static inline
#endif
#ifndef __STATIC_FORCEINLINE
#define __STATIC_FORCEINLINE static inline
#endif
#ifndef __NO_RETURN
#define __NO_RETURN __attribute__((noreturn))
#endif
#ifndef __USED
#define __USED __attribute__((used))
#endif
#ifndef __WEAK
#define __WEAK __attribute__((weak))
#endif
#ifndef __PACKED
#define __PACKED __attribute__((packed))
#endif
#ifndef __PACKED_STRUCT
#define __PACKED_STRUCT struct __attribute__((packed))
#endif
#ifndef __PACKED_UNION
#define __PACKED_UNION union __attribute__((packed))
#endif
#ifndef __ALIGNED
#define __ALIGNED(x) __attribute__((aligned(x)))
#endif
#ifndef __RESTRICT
#define __RESTRICT restrict
#endif
#ifndef __COMPILER_BARRIER
#define __COMPILER_BARRIER() __asm volatile("" ::: "memory")
#endif

#endif
`;
}

function blocks(xml, tag) {
  const result = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'g');
  for (const match of xml.matchAll(re)) result.push(match[0]);
  return result;
}

function firstBlock(xml, tag) {
  return blocks(xml, tag)[0] || '';
}

function text(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`);
  const match = xml.match(re);
  return match ? decodeXml(match[1].trim()) : '';
}

function splitList(value) {
  return String(value || '')
    .split(/[;,]/)
    .map(x => x.trim())
    .filter(Boolean);
}

function splitPaths(value) {
  return String(value || '')
    .split(';')
    .map(x => x.trim())
    .filter(Boolean);
}

function splitControls(value) {
  return String(value || '').match(/"[^"]+"|\S+/g) || [];
}

function expandKeilVars(value) {
  return String(value || '').replace(/\$\$Device:[^$]+\$/g, '');
}

function discoverToolchainIncludes() {
  const roots = [
    process.env.KEIL_ROOT,
    process.env.UV4,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Keil_v5') : '',
    'C:\\Keil_v5',
    'C:\\Keil'
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    candidates.push(
      path.join(root, 'ARM', 'ARMCLANG', 'include'),
      path.join(root, 'ARM', 'ARMCC', 'include'),
      path.join(root, 'ARM', 'INC')
    );
  }
  if (process.env.LOCALAPPDATA) {
    const stm32Tools = path.join(process.env.LOCALAPPDATA, 'stm32cube', 'bundles', 'gnu-tools-for-stm32');
    for (const versionDir of listDirs(stm32Tools)) {
      candidates.push(path.join(versionDir, 'arm-none-eabi', 'include'));
    }
  }
  return uniquePaths(candidates.filter(p => fs.existsSync(p) && fs.statSync(p).isDirectory()));
}

function uniquePaths(paths) {
  const seen = new Set();
  return paths.filter(p => {
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function decodeXml(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeTextIfChanged(file, content) {
  ensureDir(path.dirname(file));
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  fs.writeFileSync(file, content);
}

function writeWithBackup(file, content) {
  ensureDir(path.dirname(file));
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file, 'utf8');
    if (old === content) return;
    const backup = `${file}.bak`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, old);
  }
  fs.writeFileSync(file, content);
}

function mergeVscodeSettings(file, additions) {
  ensureDir(path.dirname(file));
  let current = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      const backup = `${file}.bak`;
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      current = {};
    }
  }
  const next = { ...current, ...additions };
  if (current['files.associations'] || additions['files.associations']) {
    next['files.associations'] = {
      ...(current['files.associations'] || {}),
      ...(additions['files.associations'] || {})
    };
  }
  writeTextIfChanged(file, JSON.stringify(next, null, 2) + '\n');
}

function mergeVscodeExtensions(file, additions) {
  ensureDir(path.dirname(file));
  let current = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      const backup = `${file}.bak`;
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      current = {};
    }
  }
  const next = {
    ...current,
    recommendations: uniqueStrings([...(current.recommendations || []), ...additions.recommendations]),
    unwantedRecommendations: uniqueStrings([...(current.unwantedRecommendations || []), ...additions.unwantedRecommendations])
  };
  writeTextIfChanged(file, JSON.stringify(next, null, 2) + '\n');
}

function uniqueStrings(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = String(item).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listFiles(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir).map(name => path.join(dir, name)).filter(file => fs.statSync(file).isFile());
}

function listDirs(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir).map(name => path.join(dir, name)).filter(file => fs.statSync(file).isDirectory());
}

function findOnPath(command) {
  const paths = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of paths) {
    const file = path.join(dir, command);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  if (process.platform === 'win32' && !command.toLowerCase().endsWith('.cmd') && !command.toLowerCase().endsWith('.exe')) {
    return findOnPath(`${command}.cmd`) || findOnPath(`${command}.exe`);
  }
  return '';
}

function runText(command, args) {
  const result = runProcess(command, args);
  return result.status === 0 ? result.stdout || '' : '';
}

function runProcess(command, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const line = `"${command}" ${args.map(cmdQuote).join(' ')}`;
    return childProcess.spawnSync('cmd.exe', ['/d', '/s', '/c', line], { encoding: 'utf8' });
  }
  return childProcess.spawnSync(command, args, { encoding: 'utf8' });
}

function cmdQuote(value) {
  const text = String(value);
  return /[\s"&<>|^]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function findFiles(dir, filename, depth) {
  if (depth < 0 || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  const result = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(file); }
    catch { continue; }
    if (stat.isFile() && name.toLowerCase() === filename.toLowerCase()) result.push(file);
    else if (stat.isDirectory()) result.push(...findFiles(file, filename, depth - 1));
  }
  return result;
}

function walk(dir, depth) {
  if (depth < 0 || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  const result = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'Objects' || name === 'Listings') continue;
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    if (stat.isFile()) result.push(file);
    else if (stat.isDirectory()) result.push(...walk(file, depth - 1));
  }
  return result;
}

function normalizeSlash(value) {
  return String(value).replace(/\\/g, '/');
}

try {
  main(process.argv.slice(2)).catch(error => {
    console.error(`keil-clangd: ${error.message}`);
    process.exitCode = 1;
  });
} catch (error) {
  console.error(`keil-clangd: ${error.message}`);
  process.exitCode = 1;
}
