# BananaConn. Privacy Policy

Effective: 2026-12-25 · Applies to BananaConn. 0.7.64 and later on Windows

BananaConn. is a desktop app for connecting to servers and network devices (SSH, Telnet, serial, SFTP, FTP/FTPS,
TFTP, RDP, VNC) with built-in file servers, network tools and an optional AI assistant. This policy describes what the
app stores, what it sends and to whom, and how you can delete it.

## Summary

- **The developer receives nothing.** BananaConn. has no account, no telemetry, no analytics, no crash reporting and
  no server of its own. The developer has no access to your sessions, credentials, commands, logs or AI conversations.
- **Your data stays on your PC** in the places listed below, unless you connect to a server, use a network tool or
  send something to an AI service you configured yourself.
- **Connections made without you asking:** the update check (GitHub, or an update folder you set) and, for SSH and
  Telnet tabs you open, the remote resource monitor, which connects to the same server. Both can be turned off.
- **The AI assistant is off until you add a provider.** If you choose a cloud provider, the text you send goes to
  that provider under your account and its terms. BananaConn. has no AI processors or subprocessors of its own.

## 1. What is stored on your PC

All of this is stored only on the PC where BananaConn. runs. Nothing is synchronized or uploaded by the app.

| Data | Where | Limits and notes |
| --- | --- | --- |
| Sessions and folders: name, host, port, user name, notes, options, last used; detected device type; trusted FTPS certificate fingerprints | `%APPDATA%\com.administrator.bananaconn\sessions.json` | Until you delete them |
| Credential list: name, user name, type, key file path | `%APPDATA%\com.administrator.bananaconn\credentials.json` | No passwords or passphrases (see section 2) |
| App lock: salt and PBKDF2-SHA256 hash of the master password, if you set one | `%APPDATA%\com.administrator.bananaconn\master.json` | The password itself is not stored |
| Trusted RDP server certificates | `%APPDATA%\com.administrator.bananaconn\rdp_known_hosts.json` | Saved after you confirm a certificate |
| Window size and position | `%APPDATA%\com.administrator.bananaconn\.window-state.json` | |
| Settings, snippets, macros, triggers, tunnels, risky-command rules, file server and syslog preferences (no passwords), AI provider list (no keys) | App storage in `%LOCALAPPDATA%\com.administrator.bananaconn\` | Until you change or delete them |
| Quick-connect history | App storage | 12 addresses per protocol; a password written in an address is removed |
| Connection history: when each session connected, for how long and how it ended | App storage | 20 entries per saved session; no sign-in details; unsaved quick connections are not recorded |
| The saved sessions whose tabs were open when the app last closed, and the screen split then (for "Reopen tabs from last time" on the home screen) | App storage | Session IDs only, up to 40; replaced each time the app closes, removed when you reopen or dismiss them; nothing connects until you click |
| Command history (for suggestions) | App storage | 200 commands per host; commands that look like they hold a password, key or token are not kept, nor risky commands |
| Clipboard history (text copied in the app) | App storage | 30 items; text that looks like a password, key or token is not kept |
| AI conversations | App storage | 30 conversations, 3 MB in total; passwords, keys and tokens are masked before saving; images are kept only as small thumbnails |
| Folder bookmarks (remote, and this PC's own), recently edited remote files, user names typed at successful login prompts, TFTP file names, configuration backup paths | App storage | Recent items only (for example 30 bookmarks or 10 files per server, 50 servers of user names); never passwords |
| Network tool results: hosts that answered recent IP scans, the watch list, addresses recently checked with ping, trace, port check or DNS lookup | App storage | Last 20 scans; 8 recent addresses, which you can clear in the tool |
| SSH host keys | Your `%USERPROFILE%\.ssh\known_hosts`, shared with Windows OpenSSH | Added when you accept a host key; listed in *Settings → Security*, where you can remove them |
| Risky-command audit log: time, session, host, rule and command text for commands that were blocked, confirmed, cancelled or sent by broadcast input or the AI | `Documents\BananaConn\logs\risky-commands.log` (or the folder set in Settings) | Kept until you delete it. Commands are written as typed |
| Terminal logs: the text a session shows | Same logs folder, or the folder and name you set | Off by default; started by you, by a session option, or when you confirm a risky command |
| Syslog messages received | Memory; a file only if you turn on saving | Up to 20,000 messages in memory |
| Temporary files: remote files open for editing, downloaded updates, AI tool working folders, RDP clipboard files | `%TEMP%\BananaConn\` | Removed when no longer needed or replaced by newer ones |

## 2. Passwords, keys and other secrets

- Passwords, key passphrases, AI API keys and other secrets you save are stored in **Windows Credential Manager**
  (entries ending in `.BananaConn`), protected by Windows for your user account. They are not written to the
  files above.
- AI API keys are read only by the app's backend when it calls the provider; they are not exposed to the interface.
- Passwords you type at a login prompt without saving them are not stored. File server passwords are kept in memory
  only while the server runs.
- With a master password set, saved secrets cannot be read while the app is locked. The app locks itself after 15
  idle minutes by default. A forgotten master password cannot be recovered.
- Passwords the app generates or copies for you are kept out of the clipboard history, Windows clipboard history
  (Win+V) and cloud clipboard, and are cleared from the clipboard after 60 seconds if unchanged.
- Backups and exports (JSON, CSV, OpenSSH config) never contain passwords or other secrets. Imports from other apps
  never import passwords.
- Masking of secrets in histories, saved AI conversations and text sent to cloud AI recognizes common forms of
  passwords, keys and tokens. It cannot recognize every secret, so avoid pasting secrets into prompts.

## 3. Network connections

BananaConn. connects to the internet or your network only as follows.

**Without you starting it (can be turned off):**

- **Update check.** At startup, every 30 minutes and when the window regains focus (at most every 10 minutes), the
  app downloads `latest.json` from this project's GitHub releases, or from an update folder you set. The request
  carries no information about you or your sessions; GitHub sees it like any download (see the
  [GitHub Privacy Statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement)).
  An update is downloaded and installed only after you agree. Turn the check off with *Settings → Updates → Check
  for updates automatically*.
- **Remote resource monitor.** For each SSH or Telnet tab you open, the app opens a second connection to the same
  server with the same sign-in to show CPU, memory and disk use in the status bar. It runs read-only commands, types
  nothing into your terminal and pauses while no tab of that server is on screen. Turn it off with *Settings →
  Sessions → Show CPU/memory of SSH/Telnet hosts in the status bar*.

**Started by you:**

- Connections to the servers and devices you open, including file transfers, tunnels and proxies you configure.
  In RDP sessions the clipboard is shared with the remote PC by default (a session option); local drives are shared
  only if you turn that on.
- Network tools: ping, port checks, DNS lookups, traceroute, IP scans (which also read this PC's ARP table to show
  MAC addresses), continuous ping, TLS and banner checks, and Wake-on-LAN.
- Built-in FTP, TFTP and HTTP servers and the syslog receiver. None of them starts by itself. While running they
  accept connections on the port and network you chose; the HTTP and FTP servers listen only on this PC unless you
  change that.
- The OpenSSH setup helper downloads Win32-OpenSSH from its official GitHub releases and shares it on your network for
  up to 30 minutes. If you approve the Windows prompt, it adds a Windows Firewall rule named "BananaConn OpenSSH
  share" to this PC, which stays until you remove it.
- Links you open from the terminal open in your default browser.
- AI requests (section 4).

**At installation:** if the Microsoft Edge WebView2 runtime is missing, the installer downloads it from Microsoft.
The app's interface runs in WebView2, a Windows component covered by the
[Microsoft Privacy Statement](https://privacy.microsoft.com/privacystatement).

## 4. AI assistant

The AI assistant does nothing until you add a provider in *Settings → AI*. You choose where your content goes:

- **Cloud APIs:** Anthropic (Claude), OpenAI, Google (Gemini), or any OpenAI-compatible service you enter, using your
  own API key.
- **Subscription command-line tools** that you installed and signed in to on this PC (Claude Code, Codex CLI,
  Gemini CLI). The app may read these tools' settings files to list their models.
- **Local models** (Ollama, LM Studio, llama.cpp, vLLM and similar) on this PC. Nothing leaves the PC.

**What is sent:** your request; text you attach or select (for example terminal output, the last lines of output when
you ask for an explanation, a device's configuration when you ask for a review); files and images you attach; screen
captures of RDP or VNC sessions when you choose that action; earlier turns of the same conversation; and a short
description of the device type. In agent mode, the output of the commands the AI runs is also sent.

**Protections:**

- Before anything goes to a cloud or command-line provider, the app masks recognized passwords, keys and tokens.
  Host names, IP addresses and e-mail addresses are masked as well if you turn on *Settings → AI → Mask IP addresses
  and host names when sending to cloud AI* (off by default). Attached images and PDFs are not masked.
- By default the app shows what will be sent and asks you to confirm before sending to a cloud or command-line
  provider (*Show content before sending to cloud AI*).
- A conversation started with a local model is not continued with a cloud provider.
- In agent mode, read-only commands may run at once; other commands need your approval, blocked commands never run,
  and every command the AI runs is written to the audit log. You can make every command need approval, or turn
  command running off.

What a provider does with your content is governed by your agreement with that provider, for example the
[Anthropic Privacy Policy](https://www.anthropic.com/legal/privacy),
[OpenAI Privacy Policy](https://openai.com/policies/privacy-policy) and
[Google Privacy Policy](https://policies.google.com/privacy). BananaConn. does not receive a copy.

## 5. Reading data from other apps

Only when you ask for an import, the app reads the session files or registry entries of the app you choose to
import from, and copies sessions (never passwords) into BananaConn. SSH keys you choose to carry over are saved to
your `.ssh` folder, readable only by your account. The app reads the Windows clipboard when you paste, and shows
Windows notifications for alerts you set up, after asking for permission.

## 6. Deleting your data

- **In the app:** delete sessions, folders and credentials (this also removes the secret from Credential Manager);
  clear command history (*Settings*); clear clipboard history (all or one item); clear a session's connection
  history; delete AI conversations; forget an SSH host key (*Settings → Security*); remove the master password; turn off logging, the update
  check, the remote monitor and syslog saving.
- **Removing an AI provider** keeps its API key in the credential vault until you delete that credential.
- **Uninstalling:** the uninstaller removes the program. In the setup (.exe) uninstaller, tick the option to delete
  the application data to also remove `%APPDATA%\com.administrator.bananaconn` and
  `%LOCALAPPDATA%\com.administrator.bananaconn`. The MSI uninstaller does not remove them.
- **Left after uninstalling in every case** (delete them yourself if you want them gone): Credential Manager entries
  ending in `.BananaConn`; `Documents\BananaConn\logs` or your chosen logs folder; entries in
  `%USERPROFILE%\.ssh\known_hosts` and keys saved to `.ssh`; `%TEMP%\BananaConn`; the "BananaConn OpenSSH share"
  firewall rule, if it was added.

## 7. Children

BananaConn. is a tool for administering computers and network devices and is not directed at children.

## 8. Changes

Changes to this policy are published in this file, with the effective date above. The history of every change is
in this repository's commit history.

## 9. Contact

Questions about this policy: open an issue at <https://github.com/NijG/bananaconn/issues>.
