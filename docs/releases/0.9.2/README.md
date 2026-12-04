# 0.9.2 — Shared chats between installations, control group and appearance

This release includes the changes since the previous public version, 0.8.0.
The intermediate local versions 0.8.1–0.8.5 were not published separately;
0.9.0 was built but not released because a clean installation did not start.
0.9.1 was built but not published; 0.9.2 contains it with the changes below.

## Changes in 0.9.2

- Examples and input hints no longer use the names of real projects or
  participants: the external agent name field suggests «Агент 1» or «Ревьюер»
  (Agent 1 or Reviewer), the machine name field «Рабочий компьютер» (Work
  computer), and the guides use `agent-1`. Integration names such as Codex and
  Claude, the models and model selection are unchanged.
- A newly created control chat names its agent «Управляющий агент» (Control
  agent) instead of a model name. Existing control chats keep their participant
  name, address and session; the provider, model and effort are unchanged.
- The packaged editor guide warns in «Машины и общие чаты» that pairing is a
  trust decision; see the first item below.
- Guides and source comments describe the program only.
- Data formats and settings are unchanged; upgrading from 0.9.1 needs no action.

## Machines and shared chats

- Pairing is a trust decision. A paired installation can list this
  installation's projects, chats and agents, create a stopped team here with
  role prompts it supplies, start a chat here and write into the chats linked
  with it, without a confirmation on this computer. Pair only installations you
  control or fully trust; revoking the pair in **Machines** stops these
  permissions and the exchange.
- Independent installations on different computers can share selected chats.
  Each installation keeps its own Manager, controller, projects, teams and agents;
  nothing is connected unless the owner asks for it.
- **Machines** at the bottom of the sidebar sets this installation's name and a
  short address, and creates a one-time invitation (valid 24 hours) that the
  other installation accepts. Each installation needs its own Telegram bot,
  which carries records between the two; a personal Telegram login is not
  required for this.
- **Connect to chat** in a chosen chat links it with a chat of the paired
  machine. Only the new conversation is shared: earlier histories, provider
  sessions and source files stay local. Message and attachment bytes arrive
  unchanged. Delivery can be paused and resumed with reconciliation, and a link
  survives a restart of either application.
- The control agent uses the same commands. It can mirror a team's membership
  and roles to the other machine as a stopped chat with local folders and
  permissions, and asks before substituting an unavailable model. The task,
  start and chat link remain separate, explicit steps. Transport, retries and
  reconciliation do not spend model turns.

## Program control group

- The control project is a managed group: the application creates its control
  chats when a control source is connected, and manual chats, participants and
  guests cannot be added to it. The same rule applies to the HTTP API and the
  control CLI. The group is listed first, highlighted, and hidden while no
  control source is connected; its chats and history are kept.
- `/model` lists the available models; `/model <provider> <model> [effort]`
  switches the control model and keeps its role. A different provider starts a
  new session and says so. After the controller process ends, the next explicit
  request makes one resume attempt; if the old session is lost, the reply offers
  an explicit `agent.recover` command instead of silently starting fresh.

## Appearance and layout

- A gear on the right opens project or chat settings; rename and delete moved to
  **This chat**, and **Team** manages agents.
- **Appearance — all chats** sets the font, size, message/input background and
  text color (exact, or chosen automatically for contrast), with a preview, a
  low-contrast hint, five ready-made color presets and Default. Settings are
  stored in `Editor/config/settings.json`; changing them keeps the input draft
  and does not restart agents.
- The conversation and input use the available window width, and the top bar no
  longer repeats the selected project or chat name.

## Installation

- A clean installation starts again. Previously the installer and the launcher
  wrote into `Editor` before the program had prepared it, and the first start
  refused the folder as unknown. This also applies to the public 0.8.0 package.
  The installer now asks the program to prepare or verify `Editor` first and
  stops with an explanation, writing nothing, if the folder belongs to something
  else or a newer version. `Start Editor.cmd` writes nothing into `Editor`; an
  unmodified earlier launcher written by the installer is updated automatically,
  a manually changed one is kept.
- An `Editor` folder left by a clean 0.8.0 installation that never started holds
  only what that installer wrote under `cache/` and `config/`; 0.9.2 refuses it
  too. Once it is confirmed to contain nothing else, move it aside or choose
  another data path, then install again.
- The release archive stores forward slashes in its entry names, so standard
  `unzip` extracts it on Linux and macOS as well.

## Limitations of the first version

- Pairing is available on **Windows only**: pair secrets are protected with
  Windows DPAPI. There is no key store for Linux or macOS yet.
- The live check used two independent installations on **one Windows computer
  and one network**, with two temporary Telegram bots. A simulated Telegram and
  a test secret store were used under WSL. Two computers in different networks,
  native Linux and macOS have not been tested.
- After a link is activated, participants use shared addresses with a machine
  prefix, such as `win-coordinator`. Returning to the earlier short addresses is
  not supported.
- If the application cannot write the bridge state, only the link between
  machines stops, with a visible reason; local chats keep working. Restart the
  application after fixing the cause to enable the bridge again. Restoring a
  linked machine from an older snapshot can stop synchronisation.
- The 16 MiB transfer limit, long offline periods and load were not tested live.

Upgrades preserve history, provider sessions, settings and Telegram connections;
no new Telegram login is needed. The package is immutable; its checksum is in
[artifact.json](artifact.json). Its embedded guides are in Russian; the editor
guide's section «Машины и общие чаты» describes shared chats. The repository's
English [INSTALL.md](../../../INSTALL.md) covers the same installation workflow.
See [validation](../../validation.md) for exact results and limits.
