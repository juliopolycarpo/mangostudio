import type { FeatureMessages } from './types';

/**
 * The English `library` keys the first paint does not read (the rest stay in `en.ts`).
 * The feature's lazy chunk imports this file, so the strings arrive with the code
 * that renders them (see `FeatureNamespace` in `types.ts`).
 */
export const messages: FeatureMessages<'library'> = {
  library: {
    title: 'Library',
    subtitle: 'What each agent sees, where it lives, and where the copies disagree.',
    tabs: {
      skills: 'Skills',
      subagents: 'Subagents',
      commands: 'Commands',
      instructions: 'Instructions',
      settings: 'Settings',
      locations: 'Locations',
    },
    divergence: {
      single: 'One copy',
      uniform: 'Copies identical',
      divergent: 'Copies differ',
      'not-comparable': 'Not comparable',
      incomparable: 'Hash versions differ',
    },
    // One label per matrix glyph. Nothing here calls an absence "missing": a
    // resource Cursor does not have is usually absent on purpose.
    cellState: {
      'scan-incomplete': 'Coverage could not be verified',
      present: 'Present',
      absent: 'Absent',
      shadowed: 'Shadowed, identical',
      divergent: 'Differs from the other copies',
      'kept-different': 'Kept different on purpose',
      'only-here': 'Only here',
      incomparable: 'Cannot compare',
    },
    // What a matrix cell prints beside its glyph, and what the legend prints for
    // the glyphs where a cell is a glyph alone. The column is a fraction of the
    // table, so the sentence-length `cellState` would not fit; that one stays on
    // the accessible name, and `cellHint` is the sentence behind the tooltips.
    cellStateShort: {
      present: 'Present',
      absent: 'Absent',
      shadowed: 'Shadowed',
      divergent: 'Differs',
      'kept-different': 'Kept different',
      'only-here': 'Only here',
      incomparable: 'Cannot compare',
    },
    cellHint: {
      'scan-incomplete': 'Some locations this agent reads could not be scanned.',
      present: 'This agent reads one copy of this resource.',
      absent: 'This agent reads no copy — which is often correct.',
      shadowed: 'Two copies in different locations, holding the same content.',
      divergent: 'The content here is not the same as the other copies.',
      'kept-different': 'You decided these copies should differ.',
      'only-here': 'This is the only agent that reads the resource.',
      incomparable:
        'These copies were hashed by different runtime versions, so the hashes cannot be compared.',
    },
    invalidReason: {
      'path-escape': 'The path points outside the location.',
      'invalid-slug': 'The name is not usable as a file or directory.',
      'missing-entrypoint': 'The entrypoint file does not exist.',
      'unexpected-entry-type': 'The entry is not the expected type.',
      unreadable: 'The content could not be read.',
      'too-large': 'The content exceeds the read limit.',
      'invalid-metadata': 'The metadata could not be parsed.',
      'unsafe-name': 'One of its internal file names cannot be safely represented.',
    },
    // Entries that could not even be named as a resource (#705) — a name has to
    // pass this pattern before it can be anything more specific.
    scanDiagnostics: {
      heading: 'Some library locations could not be scanned',
      legacy:
        'This runtime does not report location scan failures. Update it to distinguish empty locations from failed scans.',
      reason: {
        'permission-denied': 'Permission denied. Check access to this location.',
        'not-directory': 'This path does not resolve to a directory.',
        unreadable: 'This location could not be read. Check the path and try again.',
      },
    },
    unreadable: {
      heading: 'Unrecognised entries',
      rule: 'Names may only use letters, numbers, "_", "-", and ".", with no spaces or other characters.',
      reason: {
        'invalid-name': 'This name does not match the allowed pattern.',
      },
    },
    format: {
      'markdown-plain': 'Markdown',
      'markdown-frontmatter': 'Markdown with frontmatter',
      mdc: 'MDC',
      'toml-agent': 'TOML agent',
      'agent-profile-db': 'Database profile',
      'json-settings': 'JSON settings',
      'toml-settings': 'TOML settings',
      'rules-dsl': 'Rules',
    },
    filters: {
      search: 'Filter by name',
      target: 'Agent',
      // The select's own label ("Agent:") already says what is being chosen.
      anyTarget: 'Any',
      location: 'Location',
      anyLocation: 'Any',
      show: 'Show',
      showAll: 'Everything',
      showDivergent: 'Only divergent',
      showKeptDifferent: 'Only kept different',
      showSingleLocation: 'Only present in one place',
      showShadowed: 'Only shadowed',
      sort: 'Sort',
      sortName: 'Name',
      sortDivergence: 'Divergence',
      sortCoverage: 'Coverage',
      sortModified: 'Modified',
      groupByLocation: 'Group by location',
      // The phone's one button for every control but the search.
      toggle: 'Filters',
    },
    tooltip: {
      path: 'Path',
      hash: 'Content',
      modified: 'Modified',
      alsoIn: 'Also in',
      absent: 'No copy in any location this agent reads.',
    },
    detail: {
      back: 'Back to the matrix',
      contentHeading: 'Content',
      coverageHeading: 'Coverage',
      // `*One` / `*Other` pair: the component picks by count (`usePlural`).
      copiesOne: '{count} copy',
      copiesOther: '{count} copies',
      modified: 'modified {when}',
      compare: 'Compare {left} ↔ {right}',
      compareHide: 'Close comparison',
      compareSelect: 'Pick two versions to compare.',
      // Introduces a path set on its own line below it, so no placeholder.
      via: 'Read from',
      alsoIn: 'Also in',
      // The badge beside each shadowed copy: whether it holds the same bytes as
      // the copy the agent actually reads.
      shadowCopy: {
        identical: 'Identical',
        differs: 'Differs',
        unknown: 'Cannot compare',
      },
      propagate: 'Propagate',
      remove: 'Remove',
      keptDifferent: {
        title: 'Kept different on purpose',
        description:
          'You accepted these versions, on every machine. New content in one of the copies brings the flag back.',
        undo: 'Flag again',
        undoError: 'This choice could not be taken back. Try again.',
      },
      notFound: 'This resource is no longer in the library.',
      loadError: 'Could not check this library resource.',
      invalidInstance: 'Unreadable copy in {location}',
      // 001 deliberately does not normalize line endings, so a CRLF/LF split is
      // a genuine divergence that looks like nothing in a diff.
      whitespaceOnlyTitle: 'The only difference is whitespace',
      whitespaceOnlyDescription:
        'The text matches once spaces, tabs, and line breaks are removed. One file saved with CRLF and another with LF genuinely diverge, even though they look identical.',
      entrypointOnly: 'The comparison covers SKILL.md; other files in the directory are not in it.',
      identicalEntrypoint:
        'The SKILL.md files are identical, so the difference is in another file in the directory.',
      notComparable:
        'This kind is read-only everywhere and each agent stores its own format, so comparing the copies says nothing actionable.',
      incomparable:
        'These copies were hashed by different runtime versions, so the hashes cannot be compared. The files may still match. Update every connected runtime to the same release, then scan again.',
    },
    diff: {
      error: 'The content of this copy could not be read.',
      identical: 'Both versions hold the same text.',
      truncated: 'The content was truncated on read, so the comparison may be incomplete.',
    },
    conflict: {
      description:
        'These resources have more than one readable version. There is no canonical copy, so the choice is yours.',
      resolved: 'Resolved',
      unresolvedOne: '{count} resource still needs a decision.',
      unresolvedOther: '{count} resources still need a decision.',
      keepPerLocation: {
        scanIncomplete:
          'Preview again once every machine is connected and all its copies can be read.',
        title: 'Keep them different',
        description:
          "Sometimes copies should differ. They stop being flagged until one of the contents changes again. You can take this back on the resource's page.",
      },
      edit: {
        title: 'Edit before adopting',
        description:
          'Start from a version or write the final text; it becomes the adopted version, a copy that exists nowhere yet.',
        placeholder: 'Final content',
        startFrom: 'Start from a version',
        startFromNone: 'Choose a version',
        loading: 'Reading that version…',
        loadError: 'That version could not be read.',
        retry: 'Try again',
        tooLarge:
          'That version is over 512 KB, too large to edit here. It can be adopted as it is.',
        notText:
          'That version is not valid UTF-8 text, so editing it here would damage it. It can be adopted as it is.',
        replaceTitle: 'Replace your text with version {version}?',
        replaceHint: 'What you wrote will be lost.',
        replace: 'Replace my text',
        keep: 'Keep my text',
        unavailable: 'A skill is a directory and cannot be adopted from edited text.',
        empty: 'Write the content before continuing.',
      },
    },
    destination: {
      description: 'Every checked location takes one write, backed up first.',
      // The most useful thing this step can say: one write can cover two agents,
      // and checking both locations creates a second copy for no reason.
      servesMultipleTargets: 'Also serves {targets}',
      unwritableAction: 'See in Environments',
      none: 'No location accepts writes for this kind of resource.',
      noneSelected: 'Check at least one destination.',
      alsoChanges: 'Writing here also changes the copy at {paths}.',
      currentContent: 'Holds {hash}',
      empty: 'Empty',
    },
    review: {
      summaryOne: 'Will write {files} file and back up {backups}.',
      summaryOther: 'Will write {files} files and back up {backups}.',
      groupCreate: 'Create',
      groupOverwrite: 'Overwrite',
      groupAdapt: 'Convert',
      groupNoop: 'Already in sync',
      groupBlocked: 'Blocked',
      // Overwrite is the destructive operation; it never lands unseen.
      overwriteDiff: 'What is being replaced',
      apply: 'Apply',
      applying: 'Applying…',
      applyError: 'The apply failed.',
      nothingToDo: 'Nothing to write with these choices.',
      keptOnly: 'No file is written.',
      mixedEditFormats:
        'Your edited text cannot be written in two formats at once: {resources}. Go back and choose destinations that use the same format.',
      clashing:
        'At a chosen destination these share files, so they cannot get different versions: {resources}. Choose one version for both, or copy only one of them.',
    },
    adaptation: {
      heading: 'Format conversion',
      fromTo: '{from} → {to}',
      strategy: {
        verbatim: 'Verbatim copy',
        mechanical: 'Mechanical conversion',
        agent: 'Model-drafted conversion',
      },
      strategyHint: {
        verbatim: 'The bytes are copied unchanged.',
        mechanical: 'A deterministic framing transform, with no model involved.',
        agent: 'A model writes the draft. It always needs review before it is applied.',
      },
      recommended: 'Recommended',
      note: {
        'metadata-added': 'Metadata added',
        'field-dropped': 'Field dropped',
        'semantic-rewrite': 'Rewritten with a change in meaning',
      },
      // `requiresReview` is always true for the `agent` strategy.
      acknowledge: 'I have read the generated draft and accept writing it.',
      acknowledgeRequired: 'Confirm you reviewed the generated draft to continue.',
      provenance: 'Drafted by {model} (prompt {version})',
    },
    blockedReason: {
      'read-only-location': 'This location is read-only.',
      'unsupported-location': 'This location does not exist on this platform.',
      'location-unwritable': 'MangoStudio cannot write to this location.',
      'location-disabled':
        'This location is switched off in the library location settings, so it is not scanned.',
      'location-scan-failed': 'This location could not be scanned. Check access and preview again.',
      'slug-mismatch': 'This location stores a single resource, and this is not it.',
      'invalid-destination':
        'The copy already here could not be read, so overwriting it is not safe.',
      'no-source-content': 'No readable copy exists to copy from.',
      'no-adapter-strategy': "No converter knows how to reach the destination's format.",
      // The machine, rather than the location. Ordered before the location's own
      // problems because nothing can be said about a directory on a box nobody
      // could reach — and telling the user to fix the location would send them
      // after the wrong thing.
      'environment-offline': 'This machine is not connected right now.',
      'environment-unsupported': 'This machine does not offer library access.',
      'environment-readonly': "This machine's owner has not allowed writing to files here.",
      'hash-domain-mismatch':
        'This machine hashes directories with a different version than the source, so a write here cannot be verified.',
      'runtime-outdated':
        'The runtime on this machine is too old to say which copies are the same file. Update it, then preview again.',
      // Removal shares this catalog; only the reasons below are unique to it.
      'shared-copy':
        'A location that uses this file cannot be included. Switch it on, or remove its link yourself.',
      'shared-resource':
        'Another resource shares files with this copy. Select it for removal too, or remove its link yourself.',
      'location-unreadable':
        '{paths} cannot be read, so MangoStudio cannot tell whether it links to this copy. Make it readable and preview again.',
      'invalid-instance':
        'This copy could not be read end to end, so it cannot be backed up faithfully. Remove it yourself.',
    },
    skipReason: {
      'user-skipped': 'Not selected',
      'already-in-sync': 'Already in sync',
      'divergence-acknowledged': 'Divergence kept on purpose',
      'not-attempted': 'An earlier failure stopped the copy, so this one was not made',
    },
    failureReason: {
      'guard-rejected': 'A safety check refused the write.',
      'adaptation-failed': 'The format conversion failed.',
      'write-failed': 'The write to disk failed.',
      'verification-failed': 'The bytes on disk after the write do not match what was intended.',
    },
    removalFailureReason: {
      'guard-rejected': 'A safety check refused the removal.',
      'backup-failed': 'The copy could not be backed up, so it was left alone.',
      'remove-failed': 'The removal failed.',
      'verification-failed': 'The copy was still there after being removed.',
    },
    removalKeptReason: {
      'user-kept': 'You chose to keep this copy.',
      absent: 'There was nothing at this location.',
      blocked: 'This location cannot be written to.',
      'not-attempted': 'An earlier failure stopped the removal before it reached this copy.',
      'rolled-back': 'It was put back after a later removal failed.',
    },
    removal: {
      title: 'Remove {count} resources',
      titleOne: 'Remove {kind} {resource}',
      remove: 'Remove',
      removing: 'Removing…',
      stepLocations: 'Choose copies',
      stepConfirm: 'Confirm',
      locationsDescription:
        'Pick the copies to remove. Nothing is selected for you: keeping a copy is always the safe answer.',
      absent: 'No copy here',
      version: 'version {hash}',
      noLocations: 'No location for this kind holds a copy that can be removed.',
      noLocationsHint:
        'Every location for this kind is either disabled in settings or unavailable on this platform.',
      previewError: 'The removal preview could not be built.',
      nothingSelected: 'Nothing is selected, so there is nothing to remove.',
      removesWith: 'The copy at {paths} shares files with this one, so both go or neither.',
      incompleteSelection: 'A selected copy shares its file with one that is not selected.',
      // Deleting the version you do not want is a legitimate way to resolve a
      // divergence — the user only needs to know that is what they are doing.
      eliminatesGroupOne: 'This is the only copy of version {hash}.',
      eliminatesGroupOther: 'All {count} copies of version {hash} are selected. None will be left.',
      eliminatesGroupHeading: 'These removals take the last copy of a version with them',
      eliminatesGroupRowOne:
        '{resource}, version {hash}: its only copy is removed, so this content will exist nowhere else.',
      eliminatesGroupRowOther:
        '{resource}, version {hash}: all {count} copies are removed, so this content will exist nowhere else.',
      confirmDescriptionOne: '{count} copy will be removed.',
      confirmDescriptionOther: '{count} copies will be removed.',
      lastCopyWarning:
        'This would leave no copy of the resource anywhere. The backup below is the only way back, and only while it is retained.',
      lastCopyAcknowledge: 'I understand this removes the last copy of {resource}.',
      acknowledgeRequired: 'Acknowledge the last-copy removal to continue.',
      lastCopyRefused:
        'The library holds fewer copies than this preview showed, so removing these would leave none. Preview again to see what is really there.',
      backupNote: 'Every removed copy is backed up first and can be restored from the result.',
      // The apply is bound to a state hash; between preview and confirm the user
      // may have edited the very copy they are about to delete.
      stale: 'The library changed since this read. Preview again before removing.',
      staleStaged:
        'An interrupted removal left a temporary copy behind. Nothing was deleted; inspect these paths and remove them yourself.',
      applyError: 'The removal failed.',
      removedCount: 'Copies removed: {count}',
      resultRemovedHeading: 'Removed',
      resultLastCopy: 'This was the last copy.',
      resultPartial:
        'A removal failed and could not be fully undone, so some copies are already gone. Use the backup below.',
      resultRolledBack: 'A removal failed, so every copy was put back.',
      resultNone: 'Nothing was removed.',
      resultKeptHeading: 'Still there',
      // One machine's copies at a time: a removal's backup is the only remaining
      // copy of what it deleted, so the verb has to name what is being restored
      // rather than promise a single undo across every machine touched.
      restore: 'Put these copies back',
    },
    result: {
      writtenCount: 'Copies written: {count}',
      appliedHeading: 'Written',
      skippedHeading: 'Skipped',
      failedHeading: 'Failed',
      none: 'Nothing was written.',
      rolledBack: 'Nothing was written: the failure was rolled back completely.',
      // The alarming case: compensation also failed and writes are still on disk.
      partial:
        'A failure could not be fully rolled back. Some writes are still on disk — use Undo.',
      backupId: 'Backup {id}',
      undo: 'Undo',
      undoing: 'Undoing…',
      undoError: 'The undo failed.',
      undone: 'Undone: {restored} restored, {removed} removed.',
      undoSkippedOne: '{count} was left alone.',
      undoSkippedOther: '{count} were left alone.',
      alsoChanged: 'Also changed the copy at {paths}.',
      undoSkipReason: {
        'changed-since-apply': 'Changed after the apply; undo left it alone.',
        'shared-copy':
          'The copy at {paths} uses this same file, and the backup does not know it. Undo left the file alone, because both would change.',
        'location-unreadable':
          '{paths} cannot be read, so MangoStudio cannot tell whether it links to this copy. Make it readable and undo again.',
        'backup-missing': 'The backup is no longer available.',
        'destination-moved':
          'This place now leads to {paths}. Put it back as it was and undo again.',
        'undo-failed': 'Could not be undone: {detail}',
        'link-not-restored':
          'This was a link, and it is not back: what it led to is gone, or the system did not allow creating it. Put that content back, or on Windows turn on Developer Mode, and undo again.',
      },
      done: 'Done',
    },
    backups: {
      pinned: '{count} pinned, holding {size}.',
      pinnedHint:
        'Pinned sets hold the last remaining copy of a resource, so retention never deletes them.',
      restoring: 'Restoring…',
      restoreError: 'This backup could not be restored.',
      purge: 'Purge',
      // Two clicks on every row, pinned or not. Ordinary sets are purgeable for
      // the first time here, and a set holding a recoverable copy must not go
      // on one click just because nothing pinned it.
      purgeConfirm: 'Delete it permanently',
      purgeCancel: 'Keep it',
      purgeError: 'This backup could not be deleted.',
      usage: '{count} backups using {size}.',
      // Singular form: there is no plural machinery, so the one-set case is a key.
      usageOne: '1 backup using {size}.',
      retention: 'We keep the last {count} or {size}, whichever comes first.',
      manage: 'Manage backups',
      back: 'Back to the matrix',
      title: 'Backups',
      description:
        'Every copy the app is holding from a propagation or a removal, with the way back from each.',
      empty: 'No backups are being held right now.',
      // Undo means opposite things by origin, so the verb is never generic. A
      // removal set only ever puts content back; a propagation set can also
      // delete the paths that propagation created.
      undoRemoval: 'Put the copies back',
      undoPropagation: 'Undo this propagation',
      undoUnknown: 'Undo',
      undoUnknownHint:
        'This backup predates the record of what wrote it, so undoing it may put content back or remove what was written.',
      origin: {
        propagation: 'Propagation',
        removal: 'Removal',
        unknown: 'Unrecorded',
      },
      columnCreated: 'Created',
      columnContents: 'Contents',
      columnSize: 'Size',
      columnOrigin: 'Origin',
      contentsUnknownOne: '{count} entry',
      contentsUnknownOther: '{count} entries',
      pinnedBadge: 'Pinned',
      // Retention evicts on the next propagation, so saying it after the fact is
      // saying it too late.
      evictsNext: 'Goes next',
      evictsNextHint:
        'The next propagation will delete this backup to stay inside the retention budget.',
      bulkHint: 'Backups are restored and deleted one set at a time, on purpose.',
      // Backups stay on the machine that owned the file, so the list is grouped
      // by machine rather than merged: two sets from two machines are two
      // different disks, and the retention budget applies to each on its own.
      retentionPerMachine: 'These bounds apply to each machine separately.',
      machineUnknown: 'Machine {id}',
      unreachable:
        'These machines could not be reached, so their backups are listed from what the hub last recorded: {machines}.',
      unavailableOffline: 'Restoring needs this machine connected.',
      unavailableManifest:
        'This set has lost the record of what it holds, so nothing can be restored from it. Deleting it still works.',
    },
    settings: {
      description:
        'Read-only. Settings from different agents have similar intent, not identical meaning.',
      comparability: 'Rough comparison',
      concept: {
        'default-permission-mode': 'Default permission mode',
        'allow-list': 'Allow list',
        'deny-list': 'Deny list',
        'selected-model': 'Selected model',
        'reasoning-effort': 'Reasoning effort',
      },
      conceptState: {
        detected: 'Detected',
        'not-detected': 'Not configured',
        'not-applicable': 'Not applicable',
      },
      // One line for the agents that have nothing to compare, instead of a card
      // each that only repeats the state.
      undetectedLine: {
        'not-detected': 'Not configured for {agents}',
        'not-applicable': 'Not applicable to {agents}',
      },
      presentation: {
        redacted: 'Value withheld for safety',
        // Says "present" on purpose. A setting nobody configured is not listed
        // at all, so the only thing this row adds over silence is that there
        // *is* something here and it is deliberately not shown.
        omitted: 'Present, but never shown',
      },
      sourceHeading: 'Files read',
      sourceAbsent: 'Does not exist',
      parseFailure: {
        'invalid-json': 'Invalid JSON',
        'invalid-toml': 'Invalid TOML',
        'invalid-rules': 'Rules could not be parsed',
        unreadable: 'Could not be read',
        'not-regular-file': 'Not a regular file',
        'too-large': 'Too large to read',
      },
      empty: 'No settings were found to compare.',
    },
    // The same nouns inside a sentence ("Propagate skill gh"), where the label
    // above would put a capital in the middle of it.
    kindsInline: {
      skill: 'skill',
      subagent: 'subagent',
      command: 'command',
      instruction: 'instruction',
      setting: 'setting',
      hook: 'hook',
    },
    locationSettings: {
      description:
        'Only the directories switched on here are scanned. This applies to every machine; the state beside each one is what the selected machine reports.',
      /**
       * Shown instead of the switches until the hub has detected which agent
       * CLIs are installed: the enablement it would show is a placeholder.
       */
      detecting: 'Detecting installed agents…',
      scan: 'Scan',
      /** Accessible name: every row's switch reads "Scan" on screen. */
      scanLocation: 'Scan {location}',
      alwaysOn: 'Always scanned',
      alwaysOnHint: 'MangoStudio owns this directory and cannot be blind to it.',
      saveError: 'The scan setting could not be saved.',
      entriesOne: '{count} entry',
      entriesOther: '{count} entries',
      missing: 'does not exist yet',
      readOnly: 'read-only',
      unsupported: 'unavailable on this platform',
    },
    matrix: {
      resourceColumn: 'Resource',
      selectAll: 'Select every visible resource',
      selectRow: 'Select {resource}',
      // Every cell is announced in words: the glyph alone is not accessible.
      cellLabel: '{resource} on {target}: {state}',
      openDetail: 'Open {resource}',
      legend: 'Legend',
      empty: 'No resources of this kind were found.',
      emptyHint: 'The locations MangoStudio reads may be empty or disabled.',
      emptyFiltered: 'No resource matches these filters.',
      clearFilters: 'Clear filters',
      selectedCount: '{count} selected',
      clearSelection: 'Clear selection',
      propagate: 'Propagate',
      selectionOverLimit: 'Select at most {max} to propagate at once.',
      loadError: 'The library could not be loaded.',
      retry: 'Try again',
      locationGroup: 'In {location}',
      locationGroupOther: 'In other locations',
    },
    wizard: {
      title: 'Propagate {count} resources',
      titleOne: 'Propagate {kind} {resource}',
      cancel: 'Cancel',
      back: 'Back',
      continue: 'Continue',
      stepConflict: 'Resolve conflicts',
      stepDestinations: 'Choose destinations',
      stepReview: 'Review',
      stepResult: 'Result',
      previewError: 'The preview could not be built.',
      environmentsError: 'Your machines could not be listed.',
      // Distinct from `previewError`: nothing failed, there was nothing to ask
      // about. Retrying would only reproduce the same empty answer.
      noDestinations: 'No enabled location can hold this resource.',
      noDestinationsHint:
        'Every location for this kind is either disabled in settings or unavailable on this platform.',
      // 009 rejects an apply bound to a stale read; re-previewing is the way out.
      stale: 'The library changed since this read. Preview again before applying.',
      restale: 'Preview again',
    },
  },
};
