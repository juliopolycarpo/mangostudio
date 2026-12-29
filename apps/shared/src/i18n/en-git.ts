import type { FeatureMessages } from './types';

/**
 * The English `git` keys the first paint does not read (the rest stay in `en.ts`).
 * The feature's lazy chunk imports this file, so the strings arrive with the code
 * that renders them (see `FeatureNamespace` in `types.ts`).
 */
export const messages: FeatureMessages<'git'> = {
  git: {
    renameDiff: {
      renamedUnchanged: 'Renamed without changes to its content.',
      copiedUnchanged: 'Copied without changes to its content.',
    },
    conflictDiff: {
      'both-modified': 'Conflict: both sides changed this file.',
      'both-added': 'Conflict: both sides added this file.',
      'deleted-by-us':
        'Conflict: the current side (HEAD) deleted this file and the incoming side changed it.',
      'deleted-by-them':
        'Conflict: the incoming side deleted this file and the current side (HEAD) changed it.',
      'added-by-us':
        'Conflict: only the current side (HEAD) added a file here. This happens when both sides rename the same file.',
      'added-by-them':
        'Conflict: only the incoming side added a file here. This happens when both sides rename the same file.',
      'both-deleted':
        'Conflict: neither side kept a file at this path. This happens when both sides rename the same file.',
      sameAsOurs: 'The file on disk is the same as on the current side (HEAD).',
      sameAsTheirs: 'The file on disk is the same as on the incoming side.',
    },
    loading: 'Reading repository…',
    loadError: 'The repository state could not be read.',
    unavailableTitle: 'Git is unavailable',
    unavailableHint: 'Install Git on the server to inspect this working directory.',
    noWorkdir: 'Choose a working directory to inspect its repository.',
    noRepositoryTitle: 'No Git repository',
    noRepositoryHint: 'Initialize Git in this working directory to keep track of agent changes.',
    initialize: 'Initialize repository',
    initializing: 'Initializing…',
    initializeFailed: 'The repository could not be initialized.',
    cleanTitle: 'Working tree clean',
    cleanHint: 'No local changes to review.',
    mergePendingTitle: 'Merge not finished',
    mergePendingHint:
      'The merged files are the same as on this branch, so none is listed. Write a summary and commit to finish the merge.',
    mergePendingChangesHint:
      'Nothing is staged for the merge. If you commit now, it finishes with the files as they are on this branch. If a change below belongs to the merge, stage it first.',
    operation: {
      titles: {
        merge: 'Merge not finished',
        'cherry-pick': 'Cherry-pick not finished',
        revert: 'Revert not finished',
        rebase: 'Rebase not finished',
        am: 'Patches not fully applied',
      },
      merge: 'Commit to finish the merge, or give it up with "git merge --abort" in a terminal.',
      cherryPick:
        'Until it is finished, a commit made here can take the picked commit’s author, even for other work. Run "git cherry-pick --continue" in a terminal to finish it, or "git cherry-pick --abort" to give it up.',
      cherryPickNothingStaged:
        'Nothing is staged for it, and a commit made here can take the picked commit’s author, even for other work. If nothing of it is left to commit, run "git cherry-pick --skip" in a terminal, or "git cherry-pick --abort" to give it up.',
      revert:
        'Commit or run "git revert --continue" to finish it, or "git revert --abort" to give it up.',
      revertNothingStaged:
        'Nothing is staged for it. If nothing of it is left to commit, run "git revert --skip" in a terminal, or "git revert --abort" to give it up.',
      replaying:
        'Resolve and stage any conflicts, then run "git {operation} --continue" in a terminal. It keeps the author and message of the commit being applied, so there is no commit box here. "git {operation} --abort" gives it up.',
      paused:
        'Git stopped here so you can change things. Commit what you need, then run "git rebase --continue" in a terminal. "git rebase --abort" goes back to where it started.',
      betweenCommits:
        'This step is committed, and more commits are waiting. Run "git {operation} --continue" in a terminal to go on, or "git {operation} --abort" to give up the rest.',
      appliedByHand:
        'This step is committed. Run "git {operation} --skip" in a terminal to go on. It keeps your commit.',
      switchRefused:
        'Branches cannot be switched while "git {operation}" is in progress. Run "git {operation} --continue" or "git {operation} --abort" in a terminal first.',
    },
    detachedAt: 'Detached at {commit}',
    navigation: {
      changes: 'Changes',
      history: 'History',
    },
    menu: {
      open: 'More repository actions',
      stash: 'Stashes…',
      amend: 'Amend latest commit…',
      prune: 'Prune deleted branches on fetch',
    },
    branch: {
      menu: 'Change branch',
      itemMenu: 'More actions for {branch}',
      tracking: 'Tracking {upstream}',
      switchTo: 'Switch to {branch}',
      checkoutRemote: 'Check out {branch}',
      create: 'Create branch',
      createPlaceholder: 'feat/branch-name',
      created: 'Created and switched to {branch}.',
      switched: 'Switched to {branch}.',
      actionError: 'The branch could not be changed.',
      empty: 'No local branches found.',
      localSection: 'Local',
      remoteSection: 'Remote',
      checkoutBlockedTitle: 'Local changes block this switch',
      checkoutBlockedHint:
        'Stash the current work, including untracked files, then switch branches safely.',
      conflictingPaths: 'Files that would be overwritten',
      cancel: 'Keep current branch',
      stashAndSwitch: 'Stash and switch',
      stashMessage: 'Before switching to {branch}',
      rename: 'Rename',
      renameTitle: 'Rename {branch}',
      renameLabel: 'New branch name',
      renameConfirm: 'Rename branch',
      renameCancel: 'Cancel',
      renamed: 'Renamed the branch to {branch}.',
      delete: 'Delete',
      deleteTitle: 'Delete {branch}?',
      deleteHint: 'Removes the local branch. Commits reachable from another branch stay.',
      deleteConfirm: 'Delete branch',
      deleteCancel: 'Keep branch',
      deleted: 'Deleted branch {branch}.',
      deleteNotMergedTitle: 'The branch has unmerged work',
      deleteNotMergedHint:
        'Commits on this branch exist nowhere else. Deleting it anyway discards that work.',
      deleteNotMergedConfirm: 'Delete anyway',
      deleteChanged:
        'Nothing was deleted: {branch} changed after you were asked. Delete it again to see where it is now.',
    },
    keepCommits: {
      title: 'These commits are on no branch',
      hint: 'HEAD is detached, and no branch or tag has the commits up to this one. If you go on without a branch, you can no longer reach them from here, and Git deletes them in time.',
      nameLabel: 'Name of the branch that keeps them',
      create: 'Create branch and go on',
      created: 'Created {branch} to keep the commits.',
      createFailed: 'The branch could not be created.',
      abandon: 'Go on without a branch',
      cancel: 'Cancel',
    },
    history: {
      loading: 'Reading history…',
      loadError: 'Commit history could not be loaded.',
      empty: 'No commits yet.',
      loadMore: 'Load older commits',
      loadingMore: 'Loading…',
      back: 'Back to history',
      // English splits one from many; `count` arrives already grouped for the
      // locale. The two labels name the signed numbers for assistive tech, which
      // would otherwise hear only "+10,826 −10,006".
      filesChangedOne: '{count} file changed',
      filesChangedOther: '{count} files changed',
      additionsLabel: 'Additions: {count}',
      deletionsLabel: 'Deletions: {count}',
      binary: 'Binary',
      commitDetails: 'Commit details',
    },
    newFolder: 'New folder. Stage it to see its files.',
    groups: {
      staged: 'Staged',
      changes: 'Changes',
      conflicted: 'Conflicts',
    },
    status: {
      modified: 'Modified',
      added: 'Added',
      deleted: 'Deleted',
      renamed: 'Renamed',
      copied: 'Copied',
      untracked: 'Untracked',
      conflicted: 'Conflicted',
      typeChanged: 'Type changed',
    },
    submodule: {
      ownChanges: 'Files changed inside this submodule. Commit or discard them there.',
      newCommits:
        'On another commit. Stage it to record that commit, or run "git submodule update" in a terminal to go back.',
    },
    actions: {
      stage: 'Stage {path}',
      unstage: 'Unstage {path}',
      stageAll: 'Stage all {group}',
      unstageAll: 'Unstage all {group}',
      groupMenu: 'More actions in {group}',
      failed: 'The Git action failed.',
      viewDiff: 'View diff for {path}',
    },
    discard: {
      restorePath: 'Discard worktree changes in {path}',
      deletePath: 'Delete untracked file {path}',
      discardAll: 'Discard everything in {group}',
      restoreAllButton: 'Discard tracked changes',
      deleteAllButton: 'Delete untracked files',
      restoreTitle: 'Discard worktree changes?',
      deleteTitle: 'Delete untracked files?',
      mixedTitle: 'Discard changes and delete files?',
      mixedHint:
        'Restores unstaged content in tracked files and deletes untracked files from disk. The deletion cannot be undone.',
      confirmMixed: 'Discard and delete',
      mixedDone: 'Changes discarded and untracked files deleted.',
      restoreHint: 'Restores only unstaged worktree content. Staged changes stay in the index.',
      deleteHint: 'Permanently deletes the selected untracked files from disk.',
      cancel: 'Cancel',
      confirmRestore: 'Discard changes',
      confirmDelete: 'Delete files',
      restored: 'Worktree changes discarded.',
      deleted: 'Untracked files deleted.',
    },
    conflicts: {
      hint: 'Resolve conflict markers in the working tree, then stage the fixed files.',
      markersTitle: 'Conflict markers are still there',
      markersHint:
        'These files still have lines such as <<<<<<< or =======. Staging marks the conflict as resolved, and a commit would include those lines.',
      markersConfirm: 'Stage anyway',
      markersCancel: 'Keep resolving',
    },
    commit: {
      titleLabel: 'Summary',
      titlePlaceholder: 'e.g. Fix redirect after sign-in',
      titleCount: '{count}/72',
      bodyLabel: 'Description (optional)',
      bodyPlaceholder: 'e.g. The redirect used an expired session',
      generate: 'Generate message',
      generating: 'Generating message…',
      generateError: 'The commit message could not be generated.',
      generateEmpty: 'The model answered without a title.',
      truncatedNotice: 'The diff was large and was truncated before generation.',
      amendLabel: 'Amend latest commit',
      amendHint: 'Replaces the latest local commit.',
      amendExit: 'Leave amend mode',
      replaying:
        'Nothing was committed: "git {operation}" is applying a commit. Stage the resolved files, then run "git {operation} --continue" in a terminal.',
      amendTargetChanged:
        'Nothing was amended: the latest commit changed since you started. Start again to see it.',
      submit: 'Commit changes',
      submitting: 'Committing…',
      success: 'Committed {hash}',
      error: 'The commit could not be created.',
      signingFailed: 'Git could not sign the commit. Check your GPG or SSH signing key.',
      signingKeyLocked:
        'Git could not sign the commit: the key needs its passphrase, and Git cannot ask for it here. Unlock the key in your SSH or GPG agent, then commit again.',
    },
    commitActions: {
      menu: 'More commit actions',
      commit: 'Commit changes',
      stageAllAndCommit: 'Stage all and commit',
      nothingStagedHint: 'Nothing is staged. Stage files, or choose "{action}" in the menu.',
      commitAndPush: 'Commit and push',
      commitAndSync: 'Commit and sync',
      stageFailed: 'The changes could not be staged. No commit was created.',
      pullFailedFirst: 'The changes could not be pulled. No commit was created.',
      pullFailed: 'Committed, but the changes could not be pulled.',
      pushFailed: 'Committed, but the push failed.',
      pushed: 'Committed and pushed {hash}',
      synced: 'Committed and synced {hash}',
    },
    pushTarget: {
      destination: 'Pushes to {remote}',
      push: 'Push branch to {remote}',
      pushCountOne: 'Push {count} commit to {remote}',
      pushCountOther: 'Push {count} commits to {remote}',
      pushed: 'Branch pushed to {remote}.',
      forcePushed: 'Branch pushed to {remote} with force-with-lease.',
      committedAndPushed: 'Committed {hash} and pushed to {remote}',
      committedAndSynced: 'Committed {hash}, pulled, and pushed to {remote}',
      upstreamGone: '{upstream} no longer exists on the remote',
      publishAgain: 'Publish branch again',
    },
    headMessage: {
      loading: 'Reading the latest commit…',
      loadError: 'The latest commit message could not be read.',
    },
    amendConfirm: {
      title: 'Amend rewrites history',
      description:
        'Amending replaces the latest commit. Only continue when rewriting local history is safe.',
      cancel: 'Cancel',
      confirm: 'Confirm amend',
    },
    commitMessageOverwrite: {
      title: 'Replace the current message?',
      description:
        'A suggestion was generated, but the form already contains text. Confirm to replace the current title and body.',
      cancel: 'Keep current message',
      confirm: 'Use suggestion',
    },
    stash: {
      title: 'Stashes',
      messageLabel: 'Stash message',
      messagePlaceholder: 'e.g. Half-done login refactor (optional)',
      includeUntracked: 'Include untracked files',
      save: 'Save stash',
      saving: 'Saving…',
      empty: 'No saved stashes.',
      loading: 'Loading stashes…',
      loadError: 'Stashes could not be loaded.',
      pop: 'Pop',
      popLabel: 'Pop the stash {message}',
      apply: 'Apply',
      applyLabel: 'Apply the stash {message} and keep it on the stack',
      drop: 'Drop',
      dropLabel: 'Drop the stash {message}',
      dropTitle: 'Drop this stash?',
      dropHint: 'Removes the entry from the stash stack. The work it holds cannot be recovered.',
      dropConfirm: 'Drop stash',
      dropCancel: 'Keep stash',
      saveSuccess: 'Work saved to a stash.',
      nothingSaved: 'Nothing was stashed: there are no changes.',
      nothingSavedTracked:
        'Nothing was stashed: tracked files have no changes. To stash new files, turn on "{option}".',
      operationUnfinished:
        'Nothing was stashed: "git {operation}" is not finished, and a stash would drop it. Finish it first, or give it up with "git {operation} --abort" in a terminal.',
      operationReplaying:
        'Nothing was stashed: "git {operation}" is applying a commit, and a stash would leave it out. Run "git {operation} --continue" or "git {operation} --abort" in a terminal first.',
      conflictsUnresolved:
        'Nothing was stashed: files are still in conflict. Resolve and stage them first.',
      popSuccess: 'Stash restored and removed.',
      applySuccess: 'Stash applied. The entry is still saved.',
      dropSuccess: 'Stash dropped.',
      actionError: 'The stash action failed.',
      changedError:
        'Nothing was changed: this stash is gone, or the list has it more than once. The list was refreshed.',
      close: 'Close stashes',
    },
    worktrees: {
      title: 'Worktrees',
      loading: 'Reading worktrees…',
      loadError: 'Could not read the worktrees of this repository.',
      empty: 'This repository has only its main worktree.',
      add: 'Add worktree',
      addTitle: 'New worktree',
      pathLabel: 'Worktree path',
      pathHint: 'Absolute, starting with ~, or relative to the repository root.',
      pathPlaceholder: '../feature-panel',
      branchLabel: 'Branch',
      branchPlaceholder: 'feat/panel',
      modeLabel: 'Branch to check out',
      modeNew: 'Create a new branch',
      modeExisting: 'Use an existing branch',
      submit: 'Create worktree',
      submitting: 'Creating…',
      cancel: 'Cancel',
      added: 'Worktree created at {path}.',
      open: 'Worktree at {path}',
      removeLabel: 'Remove the worktree at {path}',
      removeTitle: 'Remove this worktree?',
      removeHint:
        'Deletes the working directory from disk. The branch and its commits stay in the repository.',
      removeDetachedHint:
        'Deletes the working directory from disk. If it has commits that no branch or tag has, you are asked first.',
      removeConfirm: 'Remove worktree',
      removeCancel: 'Keep worktree',
      removed: 'Worktree removed.',
      force: 'Discard uncommitted work in that worktree',
      submodulesTitle: 'This worktree has submodules',
      submodulesHint:
        'Git removes it only with "{option}" on. Changes and unpushed commits inside the submodules are then lost.',
      actionError: 'The worktree action failed.',
      changedError:
        'Nothing was removed: that worktree is on another commit now. The list was refreshed.',
      badges: {
        main: 'Main',
        current: 'This chat',
        otherChat: 'Other chat',
        detached: 'Detached',
        locked: 'Locked',
        prunable: 'Prunable',
      },
      otherChatReason:
        'Another chat is working in this worktree. Point it elsewhere before removing it.',
      lockedReason: 'Locked: {reason}',
      prunableReason: 'Prunable: {reason}',
      detached: 'Detached at {commit}',
    },
  },
};
