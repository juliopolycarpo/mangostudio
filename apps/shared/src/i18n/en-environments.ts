import type { FeatureMessages } from './types';

/**
 * The English `environments` keys the first paint does not read (the rest stay in `en.ts`).
 * The feature's lazy chunk imports this file, so the strings arrive with the code
 * that renders them (see `FeatureNamespace` in `types.ts`).
 */
export const messages: FeatureMessages<'environments'> = {
  environments: {
    title: 'Environments',
    subtitle: 'What is installed, what is wrong, and what actually runs when you type.',
    /** Which machine a diagnostic tab is describing. */
    /** Per-environment permission to run install recipes on that machine. */
    trust: {
      label: 'Allow installs on this machine',
      hint: 'Runs allowlisted install recipes there, writing to that machine\u2019s disk. Remote installs need both the global install switch and this per-environment permission \u2014 the local-surface check that protects this machine says nothing about that one.',
      updateFailed: 'The install permission could not be changed.',
    },
    install: {
      confirmTitle: 'Run this install?',
      confirmDescription: 'This runs a command on this machine. Review it before continuing.',
      confirmUpdateTitle: 'Run this update?',
      confirmVersionTitle: 'Change the version?',
      confirmUninstallTitle: 'Remove {target}?',
      confirmUninstallDescription:
        'This removes {paths} from this machine. Review it before continuing.',
      runUninstall: 'Remove',
      runUpdate: 'Run update',
      runVersion: 'Change version',
      // Shown in place of the removal description when the detected tool lives
      // outside a directory MangoStudio may delete (a package-manager Bun).
      uninstallRefused:
        'MangoStudio will not remove {path}: it is not inside a .bun directory, so its folder may hold other tools. Remove it with the package manager that installed it.',
      // Shown instead of a run button when MangoStudio cannot run a recipe on
      // this machine — the copyable command is the whole offer.
      unrunnable: {
        'vendor-undocumented':
          'The vendor does not document this step, so MangoStudio only shows the command.',
        'runtime-outdated':
          "This environment's runtime is from an older release and cannot receive installer scripts. Update the runtime, or run the command yourself.",
      },
      commandLabel: 'Command',
      willWrite: 'Writes to',
      requiresNetwork: 'Requires network access',
      downloadLabel: 'Downloaded installer',
      downloadOrigin: 'Installer downloaded from {url}',
      downloadSize: '{size} received',
      profileSetup: 'Add to your shell profile once the install finishes:',
      profileAlreadyPresent: 'Already present in {files}',
      run: 'Run install',
      cancel: 'Cancel',
      close: 'Close',
      cancelRun: {
        install: 'Cancel install',
        update: 'Cancel update',
        uninstall: 'Cancel removal',
        version: 'Cancel version change',
        download: 'Cancel download',
      },
      consoleTitle: 'Command output',
      autoscroll: 'Autoscroll',
      waitingForOutput: 'Waiting for output…',
      exitSummary: 'Exited with code {code} after {duration}',
      exitSummaryNoCode: 'Exited after {duration}',
      truncated: 'The output was truncated by the server.',
      linesDroppedOne: '{count} earlier line was dropped.',
      linesDroppedOther: '{count} earlier lines were dropped.',
      streamError: 'The connection to the command output dropped.',
      streamFrameTooLong: 'The output has a line too long to show, so it was stopped.',
      reconnecting: 'Reconnecting to the console…',
      unsupported: 'This install is not supported on this platform.',
      missingRequirements: 'Install first: {requirements}',
      chainLabel: 'Install {prerequisites}, then {target}',
      chainDescription:
        'This runs {count} commands on this machine, in order. Review them before continuing.',
      chainStep: 'Step {index} of {count} · {name}',
      chainStopped: '{target} was not installed: {prerequisite} did not finish.',
      requirementUnavailable:
        '{target} needs {requirements}, and MangoStudio cannot install {requirements} on this machine. Install it yourself, then re-check.',
      runStatus: {
        install: {
          running: 'Installing…',
          succeeded: 'Install finished',
          failed: 'The install failed',
          cancelled: 'Install cancelled',
          'timed-out': 'The install timed out',
          'spawn-failed': 'The install could not be started',
          interrupted: 'The server stopped mid-install, so the outcome is unknown',
        },
        update: {
          running: 'Updating…',
          succeeded: 'Update finished',
          failed: 'The update failed',
          cancelled: 'Update cancelled',
          'timed-out': 'The update timed out',
          'spawn-failed': 'The update could not be started',
          interrupted: 'The server stopped mid-update, so the outcome is unknown',
        },
        uninstall: {
          running: 'Removing…',
          succeeded: 'Removal finished',
          failed: 'The removal failed',
          cancelled: 'Removal cancelled',
          'timed-out': 'The removal timed out',
          'spawn-failed': 'The removal could not be started',
          interrupted: 'The server stopped mid-removal, so the outcome is unknown',
        },
        version: {
          running: 'Setting the version…',
          succeeded: 'Version set',
          failed: 'The version could not be set',
          cancelled: 'Version change cancelled',
          'timed-out': 'The version change timed out',
          'spawn-failed': 'The version change could not be started',
          interrupted: 'The server stopped during the version change, so the outcome is unknown',
        },
        download: {
          running: 'Downloading…',
          succeeded: 'Download finished',
          failed: 'The download failed',
          cancelled: 'Download cancelled',
          'timed-out': 'The download timed out',
          'spawn-failed': 'The download could not be started',
          interrupted: 'The server stopped mid-download, so the outcome is unknown',
        },
      },
      guardBlockedTitle: 'Automatic install unavailable',
      copyCommandHint: 'Run this command in a terminal on this machine:',
      guardBlocked: {
        container:
          'Installs are disabled inside a container: the change would vanish on the next image build.',
        'server-not-loopback':
          'Installs are disabled while MangoStudio is reachable from other machines.',
        'client-not-loopback':
          'This request did not come from this machine, so it cannot install anything here.',
        'client-unverified':
          'MangoStudio trusts a reverse proxy, and this request carried no forwarded address, so where it came from could not be established. That refusal is what security.allowDirectLoopback = false asks for; the proxy in front of this hub has to set X-Forwarded-For.',
        disabled: 'Installs are disabled in this server configuration.',
        'environment-not-trusted':
          'This environment has not been trusted with installs. Turn it on for that machine, on its card in Environments.',
        'runtime-denied':
          'That machine refuses shell, which every install needs. Run mangostudio-runtime setup there and grant shell, or install by hand.',
      },
      enableInstalls: {
        button: 'Enable installs on this machine',
        title: 'Enable installs on this machine?',
        description:
          'MangoStudio will accept guarded install and update commands sent from a browser on this machine.',
        threatModel:
          'Enable this only for a MangoStudio process running on the same machine as its user. The setting does not override the local-surface checks that still apply.',
        confirm: 'Enable',
        success: 'Installs are enabled on this machine now. Try again.',
        envOverride:
          'An environment variable still overrides this setting, so installs stay off. Unset MANGO_ENV_INSTALLS_ENABLED, or set it to true, then try again.',
        failed: 'The setting could not be saved.',
      },
    },
    scope: {
      label: 'Environment',
      disconnected: '{environment} is not connected',
      disconnectedHint:
        'Nothing is shown rather than the last answer this machine gave, because a stale toolchain list is exactly what someone would act on.',
      connect: 'Connect',
      notPermitted: '{environment} does not report what is installed on it',
      notPermittedHint:
        'Its runtime does not offer toolchain detection. That is a setting on that machine, not a fault here.',
      libraryNotPermitted: '{environment} does not report library resources',
      libraryNotPermittedHint:
        'Its runtime does not offer library discovery. That is a setting on that machine, not a fault here.',
      libraryDisconnectedHint:
        'Nothing is shown rather than the last library matrix this machine gave, because a stale coverage answer is exactly what someone would act on.',
      compare: 'Compare',
      compareTitle: 'Compare environments',
      compareHint: 'Two machines, one table. Rows are what MangoStudio knows how to look for.',
      compareLeft: 'Left environment',
      compareRight: 'Right environment',
      compareClose: 'Close comparison',
      cellPresent: 'Present',
      cellAbsent: 'Not installed',
      cellNotPermitted: 'Not reported',
      cellFailed: 'Check failed',
      cellUnknown: 'Not checked yet',
      rowGroupRuntime: 'Toolchains',
      rowGroupAgent: 'Agents',
      rowGroupShell: 'Shells',
      presenceOn: 'on {environment}',
      presencePresent: '{environment}: installed',
      presenceAbsent: '{environment}: not installed',
    },
    origins: {
      path: 'on PATH',
      'well-known': 'well-known location',
      'version-manager': 'version manager',
      configured: 'configured',
    },
    // Renaming is display-only: the id on the wire, the tool names providers
    // see, and every API path stay exactly as they were.
    identity: {
      menu: 'Identity options for {name}',
      rename: 'Rename…',
      // For a subject whose name is not the registry's to change (an MCP server's
      // is its configured name): the same dialog without the name field.
      customize: 'Set avatar…',
      reset: 'Reset to default',
      dialogTitle: 'Rename {name}',
      customizeDialogTitle: 'Set avatar for {name}',
      nameLabel: 'Display name',
      namePlaceholder: '{name}',
      nameHint: 'Leave empty to keep the default name. Only what you read changes.',
      monogramLabel: 'Monogram',
      monogramHint: 'One or two characters for the avatar. Leave empty to derive it from the name.',
      monogramInvalid: 'Use one or two characters, without spaces.',
      preview: 'Preview',
      imageLabel: 'Image',
      imageModeNone: 'No image',
      imageModeUpload: 'Upload',
      imageModeUrl: 'Address',
      imageChoose: 'Choose a file…',
      imageReplaceFile: 'Choose another…',
      imageNoFile: 'No file chosen',
      imageStoredFile: 'Using the image you uploaded',
      imageFileHint: 'PNG, JPEG, or WebP, up to 512 KB. SVG files are not accepted.',
      imageFileTooLarge: 'That file is larger than 512 KB. Choose a smaller one.',
      imageRightsNotice: 'Only upload an image you hold the rights to use.',
      imageUrlLabel: 'Image address',
      imageUrlPlaceholder: 'https://example.com/logo.png',
      imageUrlInvalid: 'Enter an address starting with https://.',
      imageCacheLabel: 'Cache this image here',
      imageCacheOnNotice:
        'The image is downloaded once and served from this machine. The remote site is never contacted again.',
      imageCacheOffNotice:
        'Your browser loads the image from the remote site every time it is shown. That site can count those requests, learn your approximate location from your IP address, and change the image after you save it — including to something you would not want shown.',
      save: 'Save',
      cancel: 'Cancel',
      saveFailed: 'The changes could not be saved.',
      resetFailed: 'The identity could not be reset.',
    },
    loadError: 'The environment state could not be loaded.',
    overview: {
      description: 'What this machine can run agents with, and what needs attention.',
      // Each section is a summary of a tab, so its link says which one it opens.
      // A sentence per tab rather than a template around the tab's label: the
      // label is capitalised for a tab strip, and a sentence is not.
      open: {
        runtimes: 'Open toolchains',
        agents: 'Open agents',
        health: 'Open health',
        library: 'Open library',
        machine: 'Open this machine',
      },
      agentDetails: 'Details',
      agentsEmpty: 'No agent CLI was found on this machine.',
      agentsEmptyHint: 'MangoStudio can install one for you from the Agents tab.',
      toolchainsEmpty: 'No toolchain was found on this machine.',
      healthClear: 'Nothing needs attention.',
      libraryEmpty: 'No library resources were found yet.',
      libraryPresent: '{count} present',
      libraryDivergent: '{count} divergent',
      libraryNone: 'Reads nothing yet',
      // The overview's "before you start" checklist. Every row reads state the
      // Toolchains, Agents, and This machine tabs already fetch — there is no
      // dedicated endpoint behind this section.
      setup: {
        title: 'Setup',
        description: 'What a new machine needs before agents can run on it.',
        status: {
          done: 'Done',
          todo: 'To do',
          optional: 'Optional',
          /** The check behind the row is still running, or it failed. */
          unknown: 'Not checked',
        },
        git: {
          label: 'Git',
          explanation: 'Agents use Git to inspect history and commit their own changes.',
        },
        node: {
          label: 'A current Node.js',
          explanation: 'Some agent CLIs and MCP servers need a supported Node.js LTS to run.',
        },
        bun: {
          label: 'Bun',
          explanation:
            'MangoStudio itself runs on Bun. Optional here unless one of your agents needs it too.',
        },
        agent: {
          label: 'A model or an agent CLI',
          explanation:
            'Either one is enough to chat: a model key, added in Settings → Connectors, or an agent CLI that is installed and signed in.',
        },
        hubService: {
          label: 'MangoStudio running as a service',
          explanation: 'A per-user service keeps MangoStudio running after you close its window.',
        },
        gitDarwinRemedy: 'Run this in a terminal:',
        gitLinuxRemedy: "Install it with your Linux distribution's package manager.",
      },
    },
    onboarding: {
      title: 'Set up a new machine',
      progress: 'Step {step} of {total} · {name}',
      steps: {
        reach: 'Reach it',
        'end-state': 'End state',
        install: 'Runtime',
        permissions: 'Permissions',
        provision: 'Provision',
        tools: 'Tools',
        library: 'Library',
        done: 'Done',
      },
      continue: 'Continue',
      back: 'Back',
      finish: 'Finish',
      close: 'Close',
      missingEnvironment: 'This step needs the environment that the previous one creates.',
      reachIntro:
        'MangoStudio uses your own ssh client, so keys, your agent, ~/.ssh/config and known_hosts all apply. Nothing has to be installed on the machine first.',
      reachWindows:
        'Linux and macOS targets only. Windows is not supported over SSH — pair it from its own card instead.',
      endStateLabel: 'How should MangoStudio reach it afterwards?',
      endStateSsh: 'Over SSH, every time',
      endStateSshHint:
        'MangoStudio starts the runtime there with your ssh client whenever it needs it. Nothing runs on that machine in between, and there is no service to keep alive.',
      endStatePaired: 'The machine dials MangoStudio',
      endStatePairedHint:
        'Set up once over SSH, then the runtime connects on its own and stays connected — through a router, a firewall, or MangoStudio moving to another network. It needs a service on that machine to survive reboots.',
      endStatePairingUnavailable:
        'MangoStudio could not check whether it has a public address to hand the machine. Nothing has been done on that machine yet — try again.',
      changeConnection: 'Change SSH details',
      permissionsSshIntro:
        'The runtime is on the machine. Say what MangoStudio may do with it — this is recorded on that machine, not here.',
      permissionsPairedIntro:
        'Say what MangoStudio may do on that machine. The answer is recorded there during setup, in the next step, and can be narrowed later from the card.',
      permissionsNone: 'No permissions chosen yet.',
      permissionsChosen: 'Profile: {profile}',
      permissionsChoose: 'Choose permissions',
      permissionsChange: 'Change permissions',
      provisionSshIntro:
        'MangoStudio pushes the runtime it matches, verifies its checksum, and publishes it. Running this again when the machine already has these bytes does nothing.',
      provisionPairedIntro:
        'One run over SSH: push the runtime, record your permissions, hand the machine a credential, and install the service that keeps it connected. Every step is safe to repeat.',
      provisionStartSsh: 'Install the runtime',
      provisionStartPaired: 'Set up the machine',
      toolsIntro: 'What MangoStudio found on that machine.',
      toolsProbing: 'Looking at what is installed…',
      toolsNone: 'No toolchains or agent CLIs were found there yet.',
      toolsError: 'Could not check what is installed on that machine.',
      toolsDisconnected:
        'Nothing has been probed yet — MangoStudio reads this from the machine once it is connected.',
      toolsInstallsNote:
        'Off by default. Installing on {name} needs this switch and that machine’s own permissions to agree; whichever one refuses says so.',
      libraryIntro:
        'Skills, subagents and instructions live per machine. Copying yours across is its own review — conflicts, per-destination consent, and undo — so it happens in the library.',
      libraryOpen: 'Open the library for {name}',
      libraryNotPermitted:
        'This machine’s permissions exclude the library, so there is nothing to copy across until that changes.',
      summaryReady: '{name} is set up and connected.',
      summaryPending:
        '{name} is set up. It is not connected right now — its card has the actions to finish or retry.',
      summaryTransport: 'Transport',
      summaryStatus: 'Status',
      summaryVersion: 'Runtime version',
      summaryDigest: 'Digest',
      summaryProfile: 'Profile',
      summaryUnknown: 'Not reported',
      summaryAudit: 'Run these on that machine to see what was recorded there.',
      summaryServiceCommand: 'Check the service',
    },
    versions: {
      title: 'Managed by {manager}',
      empty: 'No Node.js versions are managed by {manager} yet.',
      managerMissing: '{manager} is not installed.',
      installManager: 'Install {manager}',
      default: 'Default',
      current: 'Current',
      installLts: 'Install LTS',
      setDefault: 'Make default',
    },
    health: {
      description: 'Everything that is wrong or worth knowing, with what needs action first.',
      empty: 'Nothing needs attention.',
      emptyHint: 'Every runtime, version manager, and agent CLI is healthy.',
      incomplete: 'Some checks failed, so this list may be missing findings.',
      scope: {
        runtime: 'Runtime',
        'version-manager': 'Version manager',
        agent: 'Agent',
      },
      // The list is split by whether anything has to be done: a failing
      // finding blocks something, a warning does not.
      needsAction: 'Needs action',
      canWait: 'Can wait',
      // Optional tools that are simply not there: nothing to do, worth knowing.
      forInformation: 'For information',
      // One muted line above the informational group when nothing fails or warns.
      nothingNeedsAction: 'Nothing needs action.',
    },
    entities: {
      title: 'Execution environments',
      description: 'Where chat tools, workspaces, and Git commands run.',
      virtual: 'Built in',
      offlineCache: 'Offline cache',
      offlineCacheHint:
        'The release could not be reached, so this started from a runtime the hub verified earlier.',
      local: {
        reason: {
          'binary-missing':
            'The Local runtime binary was not found. In a source checkout, run "cargo build -p mangostudio-runtime --locked"; for an installed hub, reinstall MangoStudio or set MANGOSTUDIO_RUNTIME_BINARY.',
        },
      },
      boundElsewhereHint:
        'Another environment record, on this hub or another one, is connected to this runtime. It takes one hub connection at a time, so this record tries again at most once a minute, without disturbing that connection. Disconnect or remove the other record to use this one.',
      // A card whose runtime process has started and not said hello yet. Kept
      // beside the hint, outside the eager `status` map, so the entry bundle
      // does not pay for a phase only this page renders.
      handshakingLabel: 'Starting runtime',
      handshakingHint:
        'The runtime process started and has not answered yet. A first start can take several seconds; the hub gives up if it stays silent.',
      connect: 'Connect',
      disconnect: 'Disconnect',
      edit: 'Edit name',
      remove: 'Remove',
      save: 'Save',
      cancel: 'Cancel',
      nameLabel: 'Environment name',
      removeConfirm: 'Remove {name}? MangoStudio forgets how to reach it.',
      usage: {
        title: 'It is still in use and cannot be removed yet.',
        chats: 'Chats ({count})',
        servers: 'MCP servers ({count})',
        more: 'and {count} more',
        chatWithoutMessages: 'no messages yet',
        startedChats:
          'A chat with messages stays on its environment, because its files, its undo history and its agent session are there. Delete the chat to free the environment.',
        emptyChats: 'A chat without messages can also be opened and given another environment.',
        serversHint: 'Edit a server to give it another environment, or delete it.',
        openServers: 'Open MCP servers',
      },
      removeDialogTitle: 'Remove environment',
      removeRuntimeBytes:
        'Also delete the runtime binary on that machine ({bytes}). The answers in runtime.json and the audit log stay.',
      runtimeKeptCustomPath:
        'The runtime stays on that machine. This environment starts {path}, which MangoStudio did not put there, so delete it there yourself if you no longer need it.',
      runtimeKeptShared:
        'The runtime stays on that machine, because it is also used by: {environments}. You can delete it when you remove the last one.',
      runtimeKeptOtherAccounts: 'environments of other accounts',
      runtimeNoLongerRemovable:
        'Nothing was removed, because another environment now uses the runtime on that machine. You can still remove this one; the runtime stays.',
      actionFailed: 'The environment action failed.',
      updateFailed: 'The environment could not be updated.',
      removeFailed: 'The environment could not be removed.',
      tokenLeft: {
        keychain:
          'Environment removed, but the keychain on the hub\'s machine did not remove its connection token, which may still be there. To finish, delete these "mangostudio" entries in that keychain: {entries}',
        file: 'Environment removed, but the hub could not remove its connection token from its secrets.json file. To finish, delete these entries in that file: {entries}',
        unconfirmed:
          "Environment removed. The hub could not check whether it had a saved token. If it did, delete these entries from the hub's keychain or secrets.json: {entries}",
      },
      noManifest: 'Capabilities appear here while the runtime is connected.',
      git: 'Git {version}',
      gitUnavailable: 'Git unavailable',
      shells: 'Shells: {shells}',
      checkpoints: 'Checkpoints',
      platform: '{platform} · {arch}',
      runtimeVersionDrift:
        'This machine runs runtime {version}, which is not the release this MangoStudio ships. It still connects; update the runtime there when you can.',
      permissions: {
        title: 'Permissions',
        profile: {
          full: 'Full',
          readonly: 'Read-only',
          none: 'None',
          custom: 'Custom',
        },
        deniedIntro: 'Denied on this machine:',
        setupCommand: 'Change consent on that machine',
        allowShellHonesty:
          'Shell is allowed, so MangoStudio can run any command there that the account of the runtime can run. Denying other permissions does not limit those commands.',
        capabilities: {
          fsRead: 'Read files',
          fsWrite: 'Write files',
          shell: 'Shell',
          git: 'Git',
          probing: 'Probing',
          mcp: 'MCP',
          library: 'Library',
          checkpoints: 'Checkpoints',
          update: 'Update runtime',
          externalAgents: 'External agents',
        },
      },
      runtime: {
        title: 'Runtime',
        loading: 'Loading runtime status…',
        loadFailed: 'Could not load runtime status.',
        actionFailed: 'The runtime action failed.',
        stale: 'Stale',
        noHealth: 'No runtime health yet. Connect or install to see version and digest.',
        unenforcedContainment:
          'This runtime is too old to re-check tool paths on its own machine. A chat restricted to its working directory can still be led out of it by a symbolic link there. Upgrade the runtime.',
        version: 'v{version}',
        slot: 'slot {slot}',
        digest: '{digest}…',
        implementation: '{count} methods · build {fingerprint}',
        actions: {
          install: 'Install runtime',
          reinstall: 'Reinstall',
          upgrade: 'Upgrade',
          setup: 'Set up consent',
          download: 'Download only',
        },
        staged: {
          offer: 'Install the matching runtime ({version}, {platform}) on this machine.',
          matched: 'This machine is running the matching runtime ({version}).',
          offerHint: 'Or download it to this hub and carry it over yourself.',
          downloadOffer: 'The matching runtime for this machine is {version} ({platform}).',
          title: 'Downloaded to this hub',
          path: 'Cached file',
          verify: 'Verify it',
        },
        manual: {
          platform: 'Commands for the {platform} build.',
          platformUnknown:
            'Choose what that machine runs, then run these there in order, from one folder.',
          platformLabel: 'Platform of that machine',
          platforms: {
            'linux-x64': 'Linux, x64',
            'linux-arm64': 'Linux, ARM64',
            'linux-x64-musl': 'Linux with musl (Alpine), x64',
            'linux-arm64-musl': 'Linux with musl (Alpine), ARM64',
            'darwin-arm64': 'macOS, Apple silicon',
            'darwin-x64': 'macOS, Intel',
            'windows-x64': 'Windows, x64 (PowerShell)',
            'windows-arm64': 'Windows, ARM64 (PowerShell)',
          },
          download: 'Download on that machine',
          verify: 'Verify the download',
          install: 'Install it',
          setup: 'Record consent',
        },
        consent: {
          title: 'Runtime permissions',
          description: 'Choose what MangoStudio may do on {name}.',
          profileLabel: 'Profile',
          allowLabel: 'Capabilities',
          cancel: 'Cancel',
          confirm: 'Apply on {name}',
        },
      },
      pairing: {
        title: 'Pairing',
        description: 'The runtime on that machine dials MangoStudio with this credential.',
        endpointUnset:
          'MangoStudio does not know its own public address. Set `publicUrl` under `[server]` in config.toml (or PUBLIC_URL) so the command below points somewhere reachable.',
        // Stands between `ws://` and `/api/runtime` in the printed command.
        endpointPlaceholder: '<MangoStudio host:port>',
        noToken: 'No pairing token yet.',
        neverSeen: 'Issued. No runtime has used it yet.',
        lastSeen: 'Last used {when}.',
        issue: 'Issue token',
        rotate: 'Issue a new token',
        revoke: 'Revoke',
        revokeConfirm:
          'Revoke this pairing token? The runtime using it disconnects immediately and cannot reconnect until you issue a new one.',
        issueFailed: 'The pairing token could not be issued.',
        revokeFailed: 'The pairing token could not be revoked.',
        tokenIssued: 'Run this on that machine, in the folder you downloaded the runtime to.',
        tokenOnce:
          'The token is shown once. Issue a new one if you lose it — that also retires this one.',
        stepConnect: 'Connect it to MangoStudio',
        stepConnectPowerShell: 'On Windows, in PowerShell',
        stepService: 'Keep it running after you log out',
        serviceHint:
          'That command keeps running. When this card says Connected, stop it with Ctrl+C and install the service, which connects again now and after a restart.',
      },
      directUrl: {
        title: 'Direct URL',
        description:
          'MangoStudio dials this address. Run mangostudio-runtime serve on that machine first.',
        baseUrlLabel: 'Base URL',
        baseUrlHint: 'http://host:port or https://… — the runtime serves WebSocket on /.',
        stepServe: 'Listen for MangoStudio on that machine',
        serveBehindProxy:
          'The runtime does not serve HTTPS: have a reverse proxy on that machine forward this address to the port below.',
        stepServePowerShell: 'On Windows, in PowerShell',
        stepService: 'Keep it running after you log out',
        serviceHint:
          'That command prints the token to paste above and keeps running. Then stop it with Ctrl+C and install the service, which listens again now and after a restart.',
        tokenLabel: 'Serve token',
        tokenHint:
          'Write-only. Paste the token printed by serve. Saving it here does not change the token on that machine.',
        tokenSet: 'A token is stored in the secret store.',
        tokenMissing: 'No token stored yet. Paste one to connect.',
        tokenSave: 'Save token',
        tokenReplace: 'Replace saved token',
        tokenRefused:
          'The runtime refused the saved token. Paste the token that machine uses, save it, then connect again.',
        schemeMissing: 'Start the address with http:// or https://.',
        plaintextWarning:
          'This URL is plaintext HTTP to a public host. Prefer https:// or a private/LAN address.',
        saveFailed: 'The Direct URL settings could not be saved.',
      },
      ssh: {
        title: 'SSH',
        description:
          'MangoStudio starts the runtime on that machine with your own ssh client, over a connection it opens for each session.',
        hostInvalid: 'Give a host name or address that does not start with a dash.',
        runtimePathHint: 'Where mangostudio-runtime lives on that machine. Empty means {path}.',
        save: 'Save',
        saveFailed: 'The SSH settings could not be saved.',
        preflightTitle: 'Check it from a terminal',
        preflightHint:
          'MangoStudio runs ssh in batch mode and cannot answer a prompt, so a host key has to be accepted by connecting once yourself.',
        preflightReach: 'Reach the machine',
        preflightRuntime: 'Find the runtime',
        reason: {
          'client-missing':
            'This machine has no ssh client on PATH. Install OpenSSH here — on Windows it is an optional feature — and connect again.',
          'auth-refused':
            'That machine refused the credentials this one offered. MangoStudio never types a password: add a key the host accepts, or point this environment at one.',
          'host-key-unverified':
            'The host key is unknown, or no longer the one in known_hosts. Connect by hand once and confirm the fingerprint; MangoStudio will not accept an unknown key for you.',
          unreachable:
            'That machine did not answer. Check the address, the port, and that this machine can route to it.',
          'runtime-missing':
            'There is no runtime at the path below on that machine. Install one there, or point this environment at the binary you already have.',
          'runtime-not-executable':
            'The runtime is there but is not executable. Run chmod +x on it on that machine.',
          'setup-pending':
            'The runtime is installed but has not been set up. Run mangostudio-runtime setup on that machine to say what it may do.',
          unknown: 'ssh could not start the runtime. Press Connect to see what it reported.',
        },
      },
      container: {
        badge: 'Isolated',
        title: 'Container',
        description:
          'Tools, workspaces and Git run inside a container started from an image you already have.',
        isolationNote:
          'The sandbox constrains the agent, not MangoStudio: it keeps a tool call away from the rest of this machine. The container engine runs as MangoStudio\u2019s own user, so this is not a boundary against whoever configures this environment.',
        ephemeralNote:
          'The container filesystem is discarded when the connection ends. Anything that has to survive \u2014 a project, a package cache, an agent home \u2014 needs a mount below.',
        imageLabel: 'Image',
        imageHint:
          'Any image that ships a shell. It is never modified: the MangoStudio runtime is mounted into it read-only at start.',
        imageInvalid: 'Use a reference like name:tag, with no spaces and no leading dash.',
        engineLabel: 'Engine',
        engine: {
          docker: 'Docker',
          podman: 'Podman',
        },
        engineReady: 'Available',
        engineUnavailable: 'Not available here',
        networkOffLabel: 'Disconnect the network',
        networkOffHint:
          'Agents usually need the network to clone, fetch and install. Turn it off for a container that must not reach anything.',
        cpusLabel: 'CPU limit',
        cpusInvalid: 'Use a number greater than zero.',
        memoryLabel: 'Memory limit (MiB)',
        memoryInvalid: 'Use a whole number of at least 64.',
        limitsHint:
          'Limits bound what a runaway process consumes. They are not part of the isolation boundary.',
        runAsLabel: 'Run as (user:group)',
        runAsInvalid: 'Use two numbers separated by a colon, such as 1000:1000.',
        runAsHint:
          'Leave empty to use the image\u2019s own user, usually root. On Linux, id -u and id -g print your numbers. A container that does not run as root cannot install system packages.',
        mountsLabel: 'Mounts',
        mountsHint:
          'Absolute paths, shared between this machine and the container. Paths that would give the container control of this machine are refused.',
        mountsRunAsHint:
          'With Docker on Linux, a container that runs as root makes Git refuse your mounted projects, and the files it writes belong to root. Fill in \u201cRun as\u201d to avoid both. Leave it empty with rootless Docker or Podman, where root in the container is already your user.',
        mountAdd: 'Add mount',
        mountHostLabel: 'Path on this machine',
        mountContainerLabel: 'Path in the container',
        mountReadonly: 'Read only',
        mountRemove: 'Remove mount',
        mountIncomplete: 'Give each mount a path on both sides, or remove the row.',
        mountTooLong: 'A mount path may be at most 1024 characters.',
        mountContainerInvalid:
          'A path in the container must start with /, with no spaces or colons.',
        mountRefusal: {
          'too-many-mounts': 'An environment may mount at most {max} paths into its container.',
          whitespace: 'The host path {host} has leading or trailing whitespace.',
          'not-absolute':
            'The host path {host} is not absolute. A relative path would be resolved against whatever directory the container engine inherited.',
          'contains-colon':
            'The host path {host} contains a colon, which separates the fields of a mount specification.',
          'engine-control':
            'Mounting {host} would give the container control of the container engine, which is a way out of the container.',
          'denied-prefix':
            "Mounting {host} would expose this machine's {prefix}, which is a way out of the container.",
          'host-root':
            "Mounting {host} would expose this machine's entire filesystem, which is a way out of the container.",
          'shadows-runtime':
            '{runtimePath} is where the MangoStudio runtime is mounted. Choose another path inside the container.',
          'shadows-image-root':
            'Mounting over / would replace the image the container is built from.',
          'duplicate-target':
            'Two mounts both target {containerPath} inside the container. Give each one its own path.',
        },
        save: 'Save container settings',
        saveFailed: 'The container settings could not be saved.',
        reason: {
          'engine-missing':
            'This machine has no container engine on PATH. Install Docker or Podman here, or point this environment at the other one.',
          'engine-unreachable':
            'The engine is installed but did not answer. Start it, and make sure the account running MangoStudio may use it.',
          'image-missing':
            'The engine could not find that image. Check the name and tag, and that this machine may pull from that registry.',
          'image-pull-failed':
            'Pulling the image did not finish. Press Connect to see what the engine reported.',
          'image-unsupported':
            'That image has no shell, so MangoStudio cannot tell which runtime build it needs. Use an image that ships one.',
          'runtime-unavailable':
            'MangoStudio has no runtime build for the platform that image runs. Use an image built for a platform this release publishes.',
          unknown:
            'The engine could not start a runtime in that image. Press Connect to see what it reported.',
        },
      },
      add: {
        trigger: 'Add environment',
        title: 'Add an environment',
        description: 'Run chat tools, workspaces, and Git in a process of their own.',
        reachLabel: 'How do you reach this machine?',
        reachLocal: 'It is this machine',
        reachWsl: 'A Linux distribution on this machine',
        reachContainer: 'In an isolated container on this machine',
        containerHint:
          'Runs tools, workspaces and Git inside a disposable container on this machine, so a tool call cannot reach the rest of it. Nothing is installed: MangoStudio mounts its runtime into an image you already have.',
        reachPaired: 'Another machine that can reach MangoStudio',
        reachDirect: 'I can reach it by URL',
        stdioHint:
          'Starts the runtime that ships with MangoStudio as a child process on this machine.',
        pairedHint:
          'The runtime on that machine dials MangoStudio, so it works from behind a router or a firewall with no inbound port open.',
        pairedNext:
          'After you add it, the card issues a pairing token and prints the two commands to run on that machine.',
        directHint:
          'MangoStudio dials a runtime that is already listening. Use this on a LAN or when you terminate TLS in front of serve.',
        directBaseUrlLabel: 'Base URL',
        directTokenLabel: 'Serve token',
        directPlaintextWarning:
          'This URL is plaintext HTTP to a public host. Prefer https:// or a private/LAN address.',
        reachSsh: 'A machine I reach over SSH',
        sshHint:
          'MangoStudio starts the runtime there with your own ssh client, so keys, your agent, ~/.ssh/config and known_hosts all apply. Nothing needs to be installed first — the environment card can push the runtime and run setup for you after you add it.',
        sshHostLabel: 'Host',
        sshUserLabel: 'User',
        sshPortLabel: 'Port',
        sshIdentityFileLabel: 'Identity file',
        sshRuntimePathLabel: 'Runtime path',
        sshRuntimePathHint:
          'Where mangostudio-runtime lives on that machine. Leave empty for the default install path.',
        sshDashInvalid: 'A value starting with a dash would be read as an ssh option.',
        sshPortInvalid: 'Use a port between 1 and 65535.',
        sshPreflight:
          'Run this once from a terminal first. It proves the machine is reachable and, on a first connection, is what puts its host key in known_hosts — a step MangoStudio deliberately will not take for you.',
        sshPreflightReach: 'Reach the machine',
        idLabel: 'Identifier',
        idHint: 'Lowercase letters, digits, and single dashes. Cannot be changed later.',
        idInvalid: 'Use lowercase letters, digits, and single dashes.',
        nameLabel: 'Display name',
        nameRequired: 'Give the environment a name.',
        binaryPathLabel: 'Runtime binary path',
        binaryPathHint: 'Leave empty to use the runtime installed beside MangoStudio.',
        cwdLabel: 'Working directory',
        cwdHint: 'Leave empty to inherit the directory MangoStudio was started in.',
        wslHint:
          'Runs tools, workspaces, and Git inside a Linux distribution on this machine. The first connection installs the runtime there and starts the distribution, so it takes a while.',
        wslDistroLabel: 'Distribution',
        wslDefault: 'Default',
        wslConfigured: 'Already used by {id}',
        wslEmpty: 'No WSL distributions are installed on this machine.',
        optional: 'Optional',
        submit: 'Add environment',
        cancel: 'Cancel',
        createFailed: 'The environment could not be created.',
        reachNewMachine: 'Set up a new machine…',
        newMachineHint:
          'Walks a machine you can reach over SSH from nothing to a working environment: the runtime, its permissions, what is installed on it, and your library.',
      },
      // The toolchain summary line: what this machine's shell resolves for
      // Node and Bun, at a glance.
      toolchainSummaryNode: 'Node {version} ({source})',
      toolchainSummaryBun: 'Bun {version}',
      toolchainSummaryMissing: '{runtime} not installed',
    },
    machine: {
      description:
        'The MangoStudio process serving this page, what keeps it running, and what doctor says about the install.',
      refresh: 'Refresh',
      reconnecting: 'Waiting for the server to come back…',
      hub: {
        title: 'Hub',
        running: 'Running',
        notRunning: 'Not running',
        url: 'Address',
        pid: 'Process',
        launchLabel: 'Started',
        launch: {
          service: 'by the service',
          detached: 'in the background',
          foreground: 'in a terminal',
        },
        uptime: 'Uptime',
        version: 'Version',
        logFile: 'Log file',
        noLogFile: 'none (writes to its terminal)',
        healthLabel: 'Health',
        health: {
          ok: 'Healthy',
          unreachable: 'Not answering',
          /** Bound to one LAN address, which the loopback probe cannot reach. */
          unprobed: 'Cannot be checked from here',
        },
      },
      install: {
        title: 'Install',
        home: 'Home directory',
        logsDir: 'Logs',
        configFile: 'Config file',
        noConfigFile: 'none (defaults)',
        build: 'Build',
        standalone: 'standalone binary',
        sourceCheckout: 'source checkout',
        container: 'container',
      },
      runtime: {
        title: 'Runtime binary',
        notBuilt:
          'Not built in this source checkout. Run "cargo build -p mangostudio-runtime --locked" so Local can start.',
        missing: 'not found; Local cannot start',
        versionMismatch:
          'The runtime binary reports a different version than the hub. Local and stdio environments will refuse to connect until both match.',
      },
      hostSlot: {
        title: 'Host consent',
        absent: 'no consent file, so everything is allowed',
        profile: {
          full: 'Full access',
          readonly: 'Read only',
          none: 'Nothing allowed',
          custom: 'Custom',
        },
      },
      doctor: {
        title: 'Doctor',
        summary: 'Warnings: {warnings}, failures: {failures}',
        clear: 'Every check passed.',
        /**
         * One template per doctor label or detail, keyed by the key the check
         * carries on the wire (`MachineCheck.labelKey` / `detailKey`). The CLI
         * prints these same English strings, so an edit here changes the
         * terminal output too. A `{param}` that holds text from outside the
         * product (an OS error, a path, a version) is filled in as is.
         */
        checks: {
          'core.label.homeDirectory': 'Home directory',
          'core.label.logsDirectory': 'Logs directory',
          'core.label.runDirectory': 'Run directory',
          'core.label.config': 'Config',
          'core.label.database': 'Database',
          'core.label.frontend': 'Frontend',
          'core.label.authSecret': 'Auth secret',
          'core.label.instance': 'Instance',
          'core.label.runtime': 'Runtime',
          'core.label.runtimeBinary': 'Runtime binary',
          'core.label.runtimeSlot': 'Runtime slot ({slot})',
          'core.label.runtimeCache': 'Runtime cache',
          'core.label.sshClient': 'SSH client',
          'core.label.serverBuild': 'Server build',
          'core.label.checkoutBuild': 'Checkout build',
          'core.label.frontendBuild': 'Frontend build',
          'core.detail.directoryWritable': '{path} (writable)',
          'core.detail.directoryNotWritable': '{path} (not writable)',
          'core.detail.directoryWillBeCreated': '{path} (will be created)',
          'core.detail.directoryParentNotWritable': '{path} (parent not writable)',
          'core.detail.configFile': '{host}:{port} ({path})',
          'core.detail.configDefaults': '{host}:{port} (defaults)',
          'core.detail.configWarnings': '{message}',
          'core.detail.configUnreadable': '{message}',
          'core.detail.databaseNotChecked': 'Not checked: the configuration could not be loaded.',
          'core.detail.databaseInMemory': 'in-memory',
          'core.detail.databasePath': '{path}',
          'core.detail.frontendPresent': '{path} (present)',
          'core.detail.frontendMissing': '{path} (missing — API only)',
          'core.detail.frontendEmbeddedFiles': 'embedded in binary ({count} files)',
          'core.detail.frontendEmbeddedInServer': 'embedded in running server binary',
          'core.detail.authSecretInvalid': '{message}',
          'core.detail.authSecretSet': 'set ({minLength}+ characters)',
          'core.detail.instanceNotRunning': 'not running',
          'core.detail.instanceStale': 'stale state file (PID {pid})',
          'core.detail.instanceRunning': 'running (PID {pid}, port {port}, health not probed)',
          'core.detail.runtimeStandalone': 'v{version} {platform}-{arch} standalone',
          'core.detail.runtimeDevelopment': 'v{version} {platform}-{arch} dev',
          'core.detail.runtimeBinaryNotBuilt':
            'not built in this source checkout; Local cannot start. Run "{command}" from the repository root',
          'core.detail.runtimeBinaryMissing':
            'missing at {path}; Local cannot start. Reinstall MangoStudio so it ships beside the hub, or set MANGOSTUDIO_RUNTIME_BINARY',
          'core.detail.runtimeBinaryNoVersion': '{path} did not report a version ({reason})',
          'core.detail.runtimeBinaryNoVersionUnknown':
            '{path} did not report a version (unknown reason)',
          'core.detail.runtimeBinaryMismatch':
            'v{version} does not match hub v{hubVersion}; reinstall so both come from one release',
          'core.detail.runtimeBinaryOk': 'v{version} at {path}',
          'core.detail.runtimeSlotUnreadable':
            '{file} in {directory} {error}; run "{command}" to rewrite it',
          'core.detail.runtimeSlotPending': 'waiting for consent; run "{command}" on that machine',
          'core.detail.runtimeSlotConfigured': '{profile}  {directory}',
          'core.detail.runtimeSlotConfiguredVersion': 'v{version}  {profile}  {directory}',
          'core.detail.runtimeSlotDenied': '{profile} (denied: {denied})  {directory}',
          'core.detail.runtimeSlotDeniedVersion':
            'v{version}  {profile} (denied: {denied})  {directory}',
          'core.detail.runtimeCacheEmpty': 'empty  {directory}',
          'core.detail.runtimeCacheVersions': '{versions}  {directory}',
          'core.detail.sshClientMissing': 'no ssh on PATH; SSH environments cannot start',
          'core.detail.sshClientNoVersion': '{path} did not report a version ({reason})',
          'core.detail.sshClientNoVersionUnknown':
            '{path} did not report a version (unknown reason)',
          'core.detail.sshClientOk': '{version}  {path}',
          'core.detail.buildStampClean': '{sha} (built {builtAt}, clean, {buildType})',
          'core.detail.buildStampDirty': '{sha} (built {builtAt}, dirty, {buildType})',
          'core.detail.buildStampDirtyUnknown':
            '{sha} (built {builtAt}, dirty unknown, {buildType})',
          'core.detail.serverBuildMissing': 'running server did not report build metadata',
          'core.detail.checkoutBuildDiffers':
            'checkout {checkout} differs from server {server}; restart or rebuild if unexpected',
          'core.detail.frontendBuildMissing': '{path} missing; rebuild frontend assets to compare',
          'core.detail.frontendBuildDiffers': 'frontend {frontend} differs from server {server}',
          'install.label.installedVia': 'Installed via',
          'install.detail.installedVia': '{manager} · channel {channel}',
          'install.detail.installedViaLegacy':
            '{manager} · channel {channel} · legacy layout, run mangostudio upgrade to migrate',
          'update.label.update': 'Update',
          'update.detail.disabled': 'checks disabled',
          'update.detail.skippedEnv': 'skipped (NO_UPDATE_NOTIFIER|DO_NOT_TRACK|CI)',
          'update.detail.skippedDev': 'skipped (development build)',
          'update.detail.notChecked': 'not checked yet',
          'update.detail.checkFailed': 'check failed ({error})',
          'update.detail.available': '{version} available — run: {command}',
          'update.detail.availableUnnamed': 'a newer build available — run: {command}',
          'update.detail.upToDate': 'up to date ({version}, checked {hours}h ago)',
          'cursor.label.connector': 'Cursor connector',
          'cursor.detail.deprecated':
            'Deprecated provider. Use the Cursor CLI runner in the chat runner selector; this key no longer runs turns.',
          'chatgpt.label.secrets': 'ChatGPT secrets',
          'chatgpt.label.tokens': 'ChatGPT tokens',
          'chatgpt.label.refresh': 'ChatGPT refresh',
          'chatgpt.label.port': 'ChatGPT port',
          'chatgpt.label.auth': 'ChatGPT auth',
          'chatgpt.label.backend': 'ChatGPT backend',
          'chatgpt.detail.secretStoreUnavailable':
            'secret store unavailable — stored ChatGPT tokens cannot be read',
          'chatgpt.detail.secretStoreCorrupted':
            'secret store returned corrupted data for a token-sized write',
          'chatgpt.detail.secretStoreReachable':
            'secret store reachable (token-sized write verified)',
          'chatgpt.detail.secretStoreWriteFailed': 'token-sized write failed — {error}',
          'chatgpt.detail.connectorError': '{connector}: {error}',
          'chatgpt.detail.tokensReauthRequired':
            '{account} — session expired; sign in with ChatGPT again',
          'chatgpt.detail.tokensExpired':
            '{account} — access token expired {duration} ago (refreshes on next use)',
          'chatgpt.detail.tokensValid': '{account} — access token expires in {duration}',
          'chatgpt.detail.refreshSkipped': '{connector}: skipped — no readable token bundle',
          'chatgpt.detail.refreshRotated':
            '{account} — refresh token rotated; new access token expires in {duration}',
          'chatgpt.detail.refreshRejected':
            '{connector}: refresh rejected (invalid_grant) — sign in with ChatGPT again',
          'chatgpt.detail.portFree': '{port} free (OAuth sign-in callback)',
          'chatgpt.detail.portInUse':
            '{port} in use — new ChatGPT sign-ins will fail until it is released (Codex CLI uses the same port)',
          'chatgpt.detail.endpointReachable': '{url} (HTTP {status})',
          'chatgpt.detail.endpointFailed': '{url} ({error})',
          'skills.label.config': 'Skills config',
          'skills.label.mango': 'Skills mango',
          'skills.label.agents': 'Skills agents',
          'skills.label.claude': 'Skills claude',
          'skills.label.skill': 'Skill {key}',
          'skills.detail.configFromDefault': '{dir} (from default)',
          'skills.detail.configFromToml': '{dir} (from toml)',
          'skills.detail.configFromEnv': '{dir} (from env)',
          'skills.detail.sourceUnreadable': '{dir} (not readable)',
          'skills.detail.sourceUnreadableDisabled': '{dir} (not readable, source disabled)',
          'skills.detail.sourceMissing': '{dir} (no skills directory yet)',
          'skills.detail.sourceMissingDisabled':
            '{dir} (no skills directory yet) (source disabled)',
          'skills.detail.sourceCountOne': '{dir} — 1 skill',
          'skills.detail.sourceCountMany': '{dir} — {count} skills',
          'skills.detail.sourceCountDisabledOne': '{dir} — 1 skill (source disabled)',
          'skills.detail.sourceCountDisabledMany': '{dir} — {count} skills (source disabled)',
          'skills.detail.invalid': '{error}',
          'skills.detail.shadowed': 'shadowed by {source} source (higher precedence)',
          'skills.detail.disabled': 'disabled in settings',
          'skills.detail.precedenceUnverified':
            'higher-priority skill location could not be scanned',
          'mcp.label.probeNote': 'MCP probe',
          'mcp.label.server': 'MCP {slug}',
          'mcp.label.command': 'MCP {slug} command',
          'mcp.label.probe': 'MCP {slug} probe',
          'mcp.detail.probeNote':
            'a MangoStudio server is running; the probe spawns a second stdio child per server (safe for per-client servers)',
          'mcp.detail.serverEnabled': '{transport}, enabled',
          'mcp.detail.serverDisabled': '{transport}, disabled',
          'mcp.detail.commandMissing':
            'no command configured (stdio MCP servers require a command)',
          'mcp.detail.commandMissingDisabled':
            'no command configured (stdio MCP servers require a command, server disabled)',
          'mcp.detail.commandFound': '{command} resolvable on PATH',
          'mcp.detail.commandNotFound': '{command} not found on PATH (spawn would ENOENT)',
          'mcp.detail.commandNotFoundDisabled': '{command} not found on PATH (server disabled)',
          'mcp.detail.probeResult': '{result}',
          'library.label.locations': 'locations',
          'library.label.location': '{id}',
          'library.label.divergence': 'divergence',
          'library.detail.locationsAllWritable': '{present} of {supported} present, all writable',
          'library.detail.locationsSomeWritable':
            '{present} of {supported} present, {writable} writable',
          'library.detail.notWritable': 'not writable',
          'library.detail.stagedRemoval':
            'an interrupted removal left "{path}" behind; inspect it, then delete it by hand',
          'library.detail.divergenceHint':
            'run `mangostudio library --divergent` to list resources that differ across locations',
          'env.label.tool': '{tool}',
          'env.label.wslExecutable': 'WSL executable',
          'env.detail.versionAndPath': '{version}  {path}',
          'env.detail.versionUnknownAndPath': 'version unknown  {path}',
          'env.detail.detected': 'detected',
          'env.detail.notDetected': 'not detected',
          'env.detail.needsAttention': 'needs attention',
          'env.detail.notInstalled': 'not installed',
          'env.detail.installed': 'installed',
          'env.detail.installedManagedOne': 'installed  1 version managed',
          'env.detail.installedManagedMany': 'installed  {count} versions managed',
          'env.detail.managerVersion': '{version}',
          'env.detail.managerVersionManagedOne': '{version}  1 version managed',
          'env.detail.managerVersionManagedMany': '{version}  {count} versions managed',
          'env.detail.findingsJoined': '{findings}',
          'env.detail.wslExecutable': '{path} ({source})',
        },
      },
      logs: {
        title: 'Log',
        none: 'No log file: this server writes to the terminal it was started in.',
        readLocally:
          'Open this page from the machine the hub runs on, or run "mangostudio logs" there.',
        empty: 'The log file is empty.',
        truncated: 'Last {count} lines of {file}',
      },
      service: {
        title: 'Service',
        description:
          'A per-user service starts MangoStudio at login and brings it back after a reboot, so it is there before you open the browser.',
        installed: 'Installed',
        notInstalled: 'Not installed',
        // The supervisor could not be asked, so neither of the two above is known.
        unknown: 'Could not check',
        supervisor: {
          linux: 'systemd user unit',
          darwin: 'launchd agent',
          win32: 'Scheduled task',
          unsupported: 'No supervisor on this platform',
        },
        enabledLabel: 'At login',
        enabled: 'Enabled',
        disabled: 'Disabled',
        runningLabel: 'State',
        running: 'Running',
        stopped: 'Stopped',
        // The card's state in one word opposite its title, so it never lacks a badge.
        stateOn: 'On',
        stateOff: 'Off',
        stateUnknown: 'Unknown',
        lingerLabel: 'After logout',
        lingerOn: 'Keeps running',
        lingerOff: 'Stops at logout',
        runs: 'Runs',
        errors: {
          'no-systemd': 'This machine has no systemd, so there is no per-user service to manage.',
          'no-session-bus':
            'The user session bus is not reachable from here, so systemd could not be asked. Open a desktop session on this machine, or enable linger for this user.',
        },
      },
      actions: {
        restart: 'Restart',
        installService: 'Install service',
        uninstallService: 'Remove service',
        confirm: 'Continue',
        cancel: 'Cancel',
        confirmRestartTitle: 'Restart MangoStudio?',
        confirmRestartDescription:
          'Every chat and connection drops for a few seconds while the server comes back. This is the same as running:',
        confirmInstallTitle: 'Install the service?',
        confirmInstallDescription:
          'MangoStudio will start at login from now on. The running server hands over to the service, which drops connections for a few seconds. This is the same as running:',
        confirmUninstallTitle: 'Remove the service?',
        confirmUninstallDescription:
          'MangoStudio will no longer start at login. If the service is what is running now, it stops with it. This is the same as running:',
        runInstead: 'Run this in a terminal instead',
        refused: 'The server refused this action.',
        failed: 'The action could not be sent.',
        accepted: {
          'restarting-service':
            'Restart requested through {unit}. The page reconnects when the server is back.',
          'restarting-detached':
            'Restarting in the background. The page reconnects when the server is back.',
          'service-installed-handover':
            'Installed {unit}. Handing over to it now; the page reconnects when it is up.',
          'service-installed': 'Installed {unit}.',
          'service-removing':
            'Removing {unit}. This server stops with it; start it again with "mangostudio serve -d".',
          'service-removed': 'The service was removed. This server keeps running.',
          /** Stands in for `{unit}` when the response names no unit. */
          unnamedUnit: 'the service',
        },
        guard: {
          container:
            'This hub runs inside a container; restart it and manage its service from the container host.',
          'server-not-loopback':
            'MangoStudio is reachable from other machines, so it will not restart itself or change its service from a browser.',
          'client-not-loopback': 'This page was not opened from the machine the hub runs on.',
        },
        reasons: {
          guard: 'This action is only available from a browser on the machine the hub runs on.',
          foreground:
            'The server was started in a terminal, which owns it. Press Ctrl-C there and start it again.',
          'windows-service':
            'A scheduled task cannot stop or restart itself from inside its own process. Use the command below.',
          'already-installed': 'The service is already installed.',
          'not-installed': 'There is no service to remove.',
          'unsupported-platform': 'No per-user service manager is supported on this platform.',
          'service-unreadable': 'The service manager could not be asked; see the error above.',
          'secret-not-persisted':
            'The auth secret lives only in this process\u2019s environment, so a service could not start with it. Run the command below once in a terminal; it stores the secret first.',
          'install-failed':
            'The service manager could not install the unit here. Run the command below in a terminal instead.',
          'uninstall-failed':
            'The service manager could not remove the unit here. Run the command below in a terminal instead.',
          'config-unreadable':
            'config.toml cannot be loaded, so MangoStudio would not start again. Correct the file first; the command below says what is wrong.',
        },
      },
      update: {
        title: 'Update',
        available: 'MangoStudio {latest} is available (you run {current})',
        upgrade: 'Upgrade',
        dismiss: 'Dismiss',
        dismissAria: 'Dismiss the update notice',
        details: 'Details',
        installedVia: 'Installed via',
        channel: 'Channel',
        channelName: {
          stable: 'Stable',
          canary: 'Canary',
        },
        latest: 'Latest',
        upToDate: 'Up to date ({version})',
        checksDisabled: 'Checks disabled',
        notCheckedYet: 'Not checked yet',
        checkFailed: 'Check failed',
        updateAvailable: '{version} available',
        manager: {
          'self-managed': 'Install script',
          npm: 'npm',
          bun: 'npm (bun global)',
          pnpm: 'npm (pnpm global)',
          homebrew: 'Homebrew',
          scoop: 'Scoop',
          cargo: 'Cargo',
          docker: 'Docker image',
          source: 'Source checkout',
          unknown: 'Unknown',
        },
        refusalReasons: {
          'source-checkout':
            'This build runs from a source checkout. Rebuild it instead of upgrading it here.',
          container: 'This hub runs inside a container. Pull the new image tag instead.',
          'package-manager':
            'A package manager owns this install. Run the command below to update it.',
          'channel-unsupported':
            'The package manager that owns this install has no build on this channel.',
          'unknown-origin':
            'MangoStudio could not tell how this build was installed, so it will not try to replace it.',
          'unsupported-target':
            'There is no published build for this platform on this channel yet.',
          'windows-service':
            'A scheduled task cannot replace its own binary from inside its own process. Use the command below.',
          'in-progress': 'Another upgrade is already running from this hub.',
        },
        dialog: {
          title: 'Upgrade to {latest}?',
          description:
            'The server restarts when the new version is in place; open terminals end with it.',
          latestUnknown: 'the latest version',
        },
        stage: {
          resolve: 'Resolving the release…',
          download: 'Downloading…',
          verify: 'Verifying…',
          install: 'Installing…',
          restart: 'Restarting…',
        },
        outcome: {
          upgraded: 'Upgraded to {version}.',
          alreadyCurrent: 'Already running the latest version.',
          failedGeneric: 'The upgrade failed for an unknown reason.',
          /**
           * What the report's `restart` says happened after the pointer moved.
           * Installing is not activating: without this line an upgrade that
           * needs a hand-run restart reads as finished while the old process
           * keeps serving.
           */
          restart: {
            scheduled: 'The server is restarting with the new version.',
            'not-running': 'It starts the next time you run the server.',
            skipped: 'The server is still running the old version; restart it to use the new one.',
            manual:
              'The server is still running the old version and cannot restart itself — restart it to finish.',
          },
        },
        streamEnded: 'The connection ended before the upgrade finished.',
        streamFrameTooLong: 'The upgrade output has a line too long to show, so it was stopped.',
      },
    },
    // A binary that answered but whose version output did not parse. Applies to
    // runtimes and agent CLIs alike, which is why it lives here rather than
    // inside either section.
    versionUnknown: 'unknown version',
    lts: {
      'current-lts': 'current LTS',
      'lts-outdated-patch': 'outdated LTS patch',
      'lts-superseded': 'superseded LTS',
      'end-of-life': 'end of life',
      'current-release': 'current release',
      unknown: 'LTS status unavailable',
    },
    agents: {
      description: 'Each agent CLI, the configuration it reads, and where the Library can write.',
      versionLabel: 'Version',
      configHomeLabel: 'Configuration',
      authSignedIn: 'Signed in',
      authSignedOut: 'Not signed in',
      authUnknown: 'Sign-in state unknown',
      authUnknownHint: 'A file-presence probe cannot see a system keychain.',
      locations: 'Library locations',
      locationWritable: 'writable',
      locationReadOnly: 'read-only',
      locationMissing: 'does not exist yet',
      locationUnsupported: 'unavailable on this platform',
      locationEntriesOne: '{count} entry',
      locationEntriesOther: '{count} entries',
      notInstalled: 'Not installed',
      empty: 'No agent CLIs were detected.',
      emptyHint: 'MangoStudio can install an agent CLI for you on this machine.',
    },
    // One key per finding code: the translation is where the consequence
    // sentence lives, so it cannot be skipped.
    findings: {
      'not-found': '{runtime} was not found on PATH or in any well-known location.',
      'installed-but-not-on-path':
        '{runtime} is installed at {path}, but its folder is not on the PATH that MangoStudio started with.',
      'shadowed-by-earlier-path':
        'Typing the command runs {shadowedPath} (PATH #{shadowedPathIndex}), not {effectivePath} (PATH #{effectivePathIndex}).',
      'multiple-versions':
        'More than one {runtime} is installed ({versions}); only the first one on PATH runs.',
      'version-below-minimum':
        '{path} reports {version}, so features that need {minimumVersion} or newer will fail.',
      'version-below-minimum-for': '{version} is below the {minimumVersion} that {consumer} needs.',
      'not-executable': '{path} exists but did not answer a version query.',
      'outdated-lts': 'Version {version} is {ltsStatus} and will stop receiving fixes.',
      'managed-but-not-on-path':
        'The {manager} alias {defaultAlias} is not on the PATH that MangoStudio started with.',
      'probe-timeout': 'Probing {path} timed out, so its result is unknown.',
      'cli-not-installed': 'No command for {targetId} was found, so MangoStudio cannot invoke it.',
      'config-home-missing':
        '{configHome} does not exist, so there is no configuration to read or write yet.',
      'not-authenticated': '{targetId} is not signed in, so its calls will be rejected.',
      'version-probe-failed':
        '{path} reported a version that was not recognized, so compatibility checks are skipped.',
      'location-unwritable':
        '{path} is not writable, so MangoStudio cannot publish resources to {locationId}.',
      'prerequisite-missing':
        '{recipe} needs {requirement}, which is not installed on this machine. {remedy}',
    },
    // Where an installation's binary was found to come from, appended to the
    // effective-installation line. Every `PathSource` literal has an entry.
    pathSources: {
      system: 'system install',
      nvm: 'from nvm',
      fnm: 'from fnm',
      volta: 'from Volta',
      winget: 'from winget',
      bun: "from Bun's installer",
      'mangostudio-managed': 'managed by MangoStudio',
      scoop: 'from Scoop',
      mise: 'from mise',
    },
    runtimes: {
      description: 'Once two binaries share a name, only one runs. Here is which one.',
      effectiveLabel: 'Effective',
      pathIndexLabel: 'PATH #{position}',
      managedByLabel: 'managed by {manager}',
      versionCount: '{count} versions',
      singleVersion: '1 version',
      aliasReachable: 'reachable via {count} paths',
      otherInstallations: 'Other installations',
      noEffective: 'No usable binary was found.',
      notInstalled: '{runtime} is not installed yet.',
      install: 'Install {runtime}',
      update: 'Update {runtime}',
      uninstall: 'Uninstall {runtime}',
      empty: 'No runtimes were detected on this machine.',
      emptyHint: 'MangoStudio can set up whatever is missing for you.',
      // For a manager MangoStudio can name: Volta, Bun, itself.
      managedElsewhere: 'Managed by {manager}, not by MangoStudio.',
      // For a plain system install, which has no name to plug into the
      // template above ("Managed by the system" reads fine in English, but
      // the equivalent does not hold in every locale — this is its own
      // sentence rather than a {manager} value).
      managedBySystem: 'A system install, not managed by MangoStudio.',
      nodeVersionManager: 'Node version manager',
      prerequisiteHint:
        'A Windows package manager MangoStudio uses to run other install recipes, not something it installs itself.',
      useThisVersion: 'Use this version',
      selected: 'Selected',
      backToAutomatic: 'Back to automatic',
      toolchainAuto: 'Processes run the automatic choice: {version} from {source}.',
      // For a plain system install, which has no name to plug into the
      // template above — same reasoning as `managedBySystem`.
      toolchainAutoSystem: 'Processes run the automatic choice: {version}, a system install.',
      toolchainPinned: 'Processes run {version} from {path}.',
      // The pin names a path the latest probe no longer found, so it cannot be
      // in force: spawned processes fall back to whatever PATH resolves.
      toolchainPinMissing:
        'The pinned installation at {path} is no longer installed. Processes fall back to PATH until you pick another version or return to automatic.',
      toolchainUpdateFailed: 'The toolchain selection could not be updated.',
    },
    actions: {
      refresh: 'Re-check',
      refreshFailed: 'Re-check failed. The details below may be out of date.',
      retry: 'Try again',
      copy: 'Copy command',
      copied: 'Command copied',
      copyFailed: 'The command could not be copied.',
    },
  },
};
