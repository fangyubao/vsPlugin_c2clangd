# keil2clangd

One-command Keil MDK to clangd setup for VS Code. It does not use an LLM, upload source code, or start its own custom language server.

## k2cd: Keil to clangd

`k2cd` configures a Keil MDK project for clangd and VS Code completion. It is designed as a one-command beginner setup:

1. Finds the Keil `.uvprojx`.
2. Installs the VS Code clangd extension when VS Code is available.
3. Finds an existing `clangd`.
4. Downloads standalone clangd for Windows if it cannot find one.
5. Generates the clangd compilation database and VS Code completion settings.

Run it once in or against a Keil workspace:

```powershell
k2cd <Keil工程文件夹>
```

After that, reload VS Code or run **clangd: Restart language server**. Typing symbols such as `HAL_`, `GPIO`, `USART` should open the completion popup automatically.

`k2cd` reads `.uvprojx` and writes/merges:

- `compile_commands.json`
- `.clangd`
- `.clangd-keil/keil_compat.h`
- `.clangd-keil/summary.json`
- `.vscode/settings.json`
- `.vscode/extensions.json`

The generated VS Code settings enable automatic suggestion popups, trigger-character completion, clangd background indexing, `.h` language association, and disable Microsoft C/C++ IntelliSense for that workspace so clangd is the active C/C++ language service.

Useful options:

```powershell
k2cd . --target MyTarget
k2cd . --no-download
k2cd . --clangd C:\Tools\clangd\bin\clangd.exe
k2cd . --download-dir C:\Tools\k2cd-clangd
k2cd . --dry-run
```

Install the command locally by putting `tools` on `PATH`, or run the wrapper directly:

```powershell
tools\k2cd.cmd <Keil工程文件夹>
```

For npm/global usage after publishing or linking:

```powershell
npm link
k2cd <Keil工程文件夹>
```

## Optional Insight Navigator prototype

This repository also contains a lightweight, deterministic Source Insight-style navigator for C, C++ and Python.

- **Current Symbol & Outline** follows the cursor and shows the active symbol plus file outline.
- **Incoming Call Chain** shows expandable callers using the active language extension's call hierarchy.
- **Dependencies** separates called functions, variable reads, variable declarations/writes, macros/constants and types/classes.
- **Dependency Map** opens a larger side-by-side overview that refreshes with the cursor and includes incoming callers.
- Clicking a source-backed node jumps to its definition or occurrence.
- Pin/follow commands are available from the Command Palette and view title buttons.

For the best results, install and configure a language extension that implements document symbols and call hierarchy, such as clangd/Microsoft C/C++ for C and C++, or Pylance/Pyright for Python. The extension includes a lightweight text-analysis fallback for dependency categories.

## Run locally

1. Open this directory in VS Code.
2. Press `F5` and choose **Extension Development Host** if prompted.
3. Open a C, C++ or Python project in the new window.
4. Select the **Insight Navigator** icon in the Activity Bar.

## Scope and accuracy

This prototype intentionally has no native parser dependency. Language-aware definition and call results come from VS Code's provider APIs; fallback variable, macro and type extraction is syntax-oriented and conservative. Function pointers, Python runtime dispatch and inactive preprocessor branches require future indexing work.

## Packaging

The generated VSIX can be installed with:

```powershell
code --install-extension insight-navigator-0.1.1.vsix
```

`k2cd` keeps a `.bak` backup the first time it replaces an existing `compile_commands.json`, `.clangd`, or invalid VS Code JSON file.
