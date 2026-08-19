# c2clangd

One-command Keil MDK to clangd setup for VS Code. It does not use an LLM, upload source code, or start its own custom language server.

## Makefile 工程支持

打开包含 `Makefile` 的 C/C++ 工程后，扩展会自动解析 Makefile 中的 `CC/CXX`、`CPPFLAGS/CFLAGS/CXXFLAGS`、`-I`、`-D`、源文件、构建目标和 ELF 输出路径，并生成或合并：

默认情况下不需要运行命令：扩展在工作区打开或 Makefile 保存后自动执行配置；命令面板中的配置命令只是手动刷新入口。

发布物只有一个 `c2clangd` VSIX。首次打开 Makefile 工程时，插件会自动检查 Microsoft C/C++ 扩展、工程编译器以及嵌入式调试所需的 Cortex-Debug、OpenOCD/J-Link；缺少 VS Code 扩展时可一键安装，缺少软件工具时提供对应安装页面、设置入口和依赖清单复制功能。

ARM 工程会额外识别 `CROSS_COMPILE`、`ARCH`、`MCU`、`CPU`、`-mcpu`、`-march`、`-mthumb`、`-mfloat-abi`、`-mfpu` 等信息，并自动选择 `gcc-arm` 或 `gcc-arm64` IntelliSense 模式，同时让 clangd 查询交叉编译器的系统头文件。适用于常见的 `arm-none-eabi-*`、`arm-linux-gnueabihf-*`、`aarch64-linux-gnu-*` 和 ARM Linux 用户态工程。

- `compile_commands.json`：给 clangd 和 C/C++ IntelliSense 使用；
- `.clangd`：启用编译数据库、后台索引和诊断；
- `.vscode/c_cpp_properties.json`、`settings.json`：补全和头文件搜索路径；
- `.vscode/tasks.json`：`Makefile: Build/Clean/Run`；
- `.vscode/launch.json`：`Makefile: Debug` 调试配置；
- `.vscode/makefile-project.json`：本次解析结果清单。

检测到 STM32/`arm-none-eabi` 工程时，插件会自动生成 `C2Clangd: STM32 Debug` 配置：根据 `.ioc`、`MCU`/`DEVICE`、Makefile 内容识别芯片型号和 STM32 系列，查找已有 `.elf/.axf/.out`、`.svd`、`openocd.cfg`，并自动选择 OpenOCD 或 J-Link。首次调试前会在 VS Code 内提示并辅助安装 Cortex-Debug；OpenOCD/J-Link 这类外部工具则会提示官方下载页面。用户只需连接调试器并点击调试，不需要手写 `launch.json`。

可在命令面板执行：

- `C2Clangd: 根据 Makefile 配置 C/C++ 工程`；
- `C2Clangd: 重新解析 Makefile`；
- `C2Clangd: Makefile 构建 / 清理 / 运行 / 调试`；
- `C2Clangd: 检查当前 C/C++ 文件`。

扩展还会为 `#include` 提供 Makefile 包含目录中的头文件补全，并在保存时调用编译器进行 `-fsyntax-only` 检查。启动 Makefile 工程后，如果缺少 `ms-vscode.cpptools` 或 STM32 调试所需的 `marus25.cortex-debug`，插件会在 VS Code 内弹窗并提供“一键安装依赖”；该扩展负责 C/C++ IntelliSense、诊断和调试。`clangd`（`llvm-vs-code-extensions.vscode-clangd`）是可选的高级语义补全方案。对于只做补全和报错的工程，插件只检测 Makefile 中实际使用的编译器；检测到 STM32 调试时才额外检查 OpenOCD/J-Link。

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

## STM32CubeIDE project importer

The command **C2Clangd: 一键导入 STM32CubeIDE 工程** supports the layered STM32N6 project layout used by projects that contain a top-level `STM32CubeIDE` folder with `Appli` and `FSBL` subprojects.

It reads each child `.project` and `.cproject`, resolves Eclipse linked resources such as `PARENT-n-PROJECT_LOC`, collects include directories and preprocessor defines, and writes these workspace files:

- `compile_commands.json` for clangd and Microsoft C/C++ IntelliSense;
- `.clangd` for clangd background indexing;
- `.vscode/c_cpp_properties.json` with an `STM32CubeIDE Import` configuration;
- `.stm32cubeide-import.json` as a reproducible import manifest.

The importer is for source navigation, completion, diagnostics, and symbol lookup. It does not replace the CubeIDE build/debug pipeline or generate a CMake build system. Existing files are backed up once as `.bak` before being updated.

To use it, install this extension, open the command palette, run the import command, and choose the outer project directory containing the `.ioc` file. For the example project, choose the directory containing `991_AI_People_Detection.ioc`, not the `STM32CubeIDE` subfolder.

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
code --install-extension c2clangd-0.5.1.vsix
```

`k2cd` keeps a `.bak` backup the first time it replaces an existing `compile_commands.json`, `.clangd`, or invalid VS Code JSON file.
