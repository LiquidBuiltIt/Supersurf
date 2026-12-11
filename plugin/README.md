# SuperSurf plugin for Claude Code

A browser-control layer that lets your AI agent drive the Chrome you are already logged into.

Installing this plugin gives Claude Code the whole SuperSurf tool in one step: the SuperSurf MCP server, pinned to an exact release, and the skills that teach the agent to use it. The first `connect` starts the SuperSurf daemon on your machine. Nothing runs in the cloud.

## Install

```
/plugin marketplace add LiquidBuiltIt/Supersurf
/plugin install supersurf@supersurf
```

## The Chrome extension

SuperSurf drives Chrome through its extension. Two ways to get it:

- **Your own Chrome:** install the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/falcdhojcinkkbffgnipppcdoaehgpek), then click Enable in its popup.
- **A managed profile:** ask the agent to create one (`profile_create`). The daemon downloads the extension and starts Chromium with it loaded.

## Skills

| Skill | Use it for |
|---|---|
| `supersurf` | Every feature, the hard rules, and which skill to load next |
| `navigation` | Moving around pages, tabs and frames |
| `creating-playbooks` | Writing scripts that rerun a task without the model |
| `doctor` | Checking the install and fixing connection problems |

Requirements: Node.js and macOS or Linux. Docs: https://liquidbuiltit.github.io/Supersurf
