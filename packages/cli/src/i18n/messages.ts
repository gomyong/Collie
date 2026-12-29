export type CollieLocale = 'ko' | 'en';

function isGenericPosixLocale(val: string): boolean {
  const lower = val.trim().toLowerCase();
  return lower === '' || lower === 'c' || lower === 'posix' || lower === 'c.utf-8' || lower === 'c.utf8';
}

/**
 * Detects whether to display Korean or English CLI guidance.
 * Respects `COLLIE_LANG`, POSIX locale vars (`LC_ALL`, `LC_MESSAGES`, `LANG`),
 * and falls back to `Intl.DateTimeFormat().resolvedOptions().locale` (works on Windows too).
 */
export function detectLocale(
  env: NodeJS.ProcessEnv = process.env,
  intlLocale?: string,
): CollieLocale {
  const explicit = env.COLLIE_LANG?.trim();
  if (explicit) {
    return explicit.toLowerCase().startsWith('ko') ? 'ko' : 'en';
  }

  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const raw = env[key]?.trim();
    if (raw && !isGenericPosixLocale(raw)) {
      return raw.toLowerCase().startsWith('ko') ? 'ko' : 'en';
    }
  }

  const resolvedIntl =
    intlLocale ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().locale;
      } catch {
        return 'en-US';
      }
    })();

  return resolvedIntl.toLowerCase().startsWith('ko') ? 'ko' : 'en';
}

export function getMessages(locale: CollieLocale = detectLocale()) {
  if (locale === 'ko') {
    return {
      notInitialized:
        '이 폴더에는 아직 Collie가 준비되지 않았습니다.\n다음 할 일: `collie init`을 실행해 자동 저장을 켜세요.',
      initDone: (repoId: string) => `🐕 Collie 준비 완료 (저장소 ID: ${repoId})`,
      initStorage: (dir: string) => `   보관 위치: ${dir}`,
      initCheck: (cmd: string, status: string) => `   자동 검사: ${cmd} (${status})`,
      initNextStep:
        '   다음 할 일: 평소처럼 AI와 작업하세요. 문제가 생기면 `collie rewind`, 상태 확인은 `collie status`를 실행하세요.',
      hookAlreadyInstalled: '(이미 연결됨)',
      hookUpdated: '✓ 연결 갱신됨',
      hookInstalled: '✓ 연결 완료',
      statusNoSnapshots:
        '아직 저장된 시점이 없습니다.\n다음 할 일: `collie save "작업 설명"`으로 지금 상태를 저장하거나 AI에게 작업을 시켜보세요.',
      statusBrokenHooks: (names: string) =>
        `고장 난 에이전트 연결(${names}) — 다음 할 일: 'collie init'을 다시 실행해 복구하세요`,
      statusNoHooks:
        "자동 저장 연결이 없습니다 — 다음 할 일: 'collie init'을 실행해 자동 저장을 켜세요",
      statusNoSnapshotsWarn: '아직 저장된 시점이 없습니다',
      statusUncapturedEdits: (id: number) =>
        `#${id} 이후 아직 저장되지 않은 수정이 있습니다 ('collie save'로 저장 가능)`,
      statusSynced: (hookSummary: string, id: number) =>
        `✓ ${hookSummary} | 현재 작업 폴더가 #${id} 시점과 같습니다`,
      statusNextTip: '다음 할 일: 지금 저장 `collie save` · 되돌리기 `collie rewind`',
      saveDone: (line: string) => `✓ 현재 상태를 저장했습니다: ${line}`,
      saveNextStep: '  다음 할 일: 문제가 생기면 언제든 `collie rewind`로 이 시점으로 돌아올 수 있습니다.',
      rewindNoSnapshots:
        '되돌릴 수 있는 저장 시점이 아직 없습니다.\n다음 할 일: `collie save`로 먼저 현재 상태를 저장하세요.',
      rewindSnapshotNotFound: (id: string) =>
        `#${id}번 저장 시점을 찾을 수 없습니다.\n다음 할 일: \`collie status\`로 되돌릴 수 있는 시점 번호를 확인하세요.`,
      rewindPromptPick: '어느 시점으로 되돌아갈까요?',
      rewindCancelled: '되돌리기를 취소했습니다. 파일은 바뀌지 않았습니다.',
      rewindDryRunHeader: (id: number) => `미리보기 — #${id} 시점으로 되돌릴 때 바뀔 파일:`,
      rewindDryRunRestore: (files: string) => `  내용을 되돌릴 파일:   ${files}`,
      rewindDryRunRecreate: (files: string) => `  다시 살아날 파일:     ${files}`,
      rewindDryRunProtected: '  보호됨 (이후 커밋에서 바뀐 파일은 건드리지 않음):',
      rewindDryRunUntracked: (files: string) => `  새로 만든 파일 (그대로 유지): ${files}`,
      rewindDone: (count: number, id: number) =>
        `✓ #${id} 시점으로 파일 ${count}개를 되돌렸습니다 (Git 기록은 건드리지 않았습니다).`,
      rewindSkippedCommitted: 'ℹ 그 시점 이후 커밋에서 바뀐 파일은 보호를 위해 건너뛰었습니다:',
      rewindSkippedCommittedNext:
        '  이 파일도 되돌리려면 `collie rewind --to <번호> --include-committed`를 실행하세요.',
      rewindStaleStaged: (files: string) =>
        `⚠ 스테이징 영역(.git/index)에 이전/깨진 버전이 남아 있습니다: ${files}`,
      rewindStaleStagedNext: (files: string) =>
        `  다음 할 일: \`git reset HEAD -- ${files}\`로 스테이징을 해제하세요.`,
      rewindRecheck: (status: string) => `자동 재검사 결과: ${status}`,
      rewindSuspectNewFiles: (files: string) =>
        `⚠ 이후 새로 만들어진 파일이 오류 원인일 수 있습니다: ${files}`,
      rewindUnrelatedFiles: (files: string) => `  무관한 새 파일은 그대로 둡니다: ${files}`,
      rewindQuarantineConfirm: (files: string) =>
        `${files} 파일을 임시 보관함으로 옮기고 다시 검사할까요? (언제든 collie undo로 복구 가능)`,
      rewindQuarantinedDone: (files: string, status: string) =>
        `✓ ${files} 파일을 임시 보관함으로 옮겼습니다 -> 재검사 결과: ${status}`,
      rewindUndoHint: '다음 할 일: 방금 되돌리기를 취소하려면 `collie undo`를 실행하세요.',
      rewindInterrupted: (startedAt: string, preId: number, targetId: number) =>
        `⚠ ${startedAt}에 중단된 되돌리기 기록이 있습니다 (#${preId} -> #${targetId}).`,
      rewindInterruptedNext:
        '  다음 할 일: `collie undo`로 깨끗하게 취소하거나, 계속 진행해 복원을 마치세요.',
      undoNoPrevious:
        '취소할 최근 되돌리기 기록이 없습니다.\n다음 할 일: `collie status`로 저장된 시점을 확인하세요.',
      undoDone: (
        preId: number,
        restored: number,
        unquarantined: number,
        moved: number,
        preUndoId: number,
      ) =>
        `✓ 되돌리기를 취소했습니다 (#${preId} 기준: 복원 ${restored}개, 보관함 복구 ${unquarantined}개, 보관함 이동 ${moved}개 · 직전 안전 백업 #${preUndoId}).`,
      undoMovedRecreated: '  되돌리기로 살아났던 파일을 임시 보관함으로 옮겼습니다:',
      undoSkippedModified: '  ⚠ 되돌리기 뒤에 새로 수정한 파일은 덮어쓰지 않고 그대로 두었습니다:',
      undoSkippedQuarantined:
        '  ⚠ 같은 이름의 파일이 이미 있어 보관함 파일은 덮어쓰지 않고 유지했습니다:',
      undoNextStep: '  다음 할 일: `collie status`로 현재 상태를 확인하세요.',
      pruneDone: (deleted: number, kept: number, beforeKb: string, afterKb: string) =>
        `✓ 오래된 스냅샷 ${deleted}개를 정리했습니다 (${kept}개 유지). 용량: ${beforeKb}KB -> ${afterKb}KB`,
      unexpectedErrorNext: '다음 할 일: 문제가 계속되면 `collie status`로 상태를 확인해 보세요.',
      menuPrompt: '무엇을 할까요?',
      menuStatus: '지금 상태 보기',
      menuSave: '지금 상태 저장하기',
      menuRewind: '이전 시점으로 되돌리기',
      menuCancelled: '종료했습니다.',
      initHomeDirBlocked:
        '홈 폴더에서는 Collie를 시작할 수 없습니다.\n다음 할 일: 실제 프로젝트 폴더로 이동(`cd 내_프로젝트`)한 뒤 `collie init`을 실행하세요.',
      initGitMissing:
        '이 컴퓨터에 Git이 설치되어 있지 않아 Collie를 시작할 수 없습니다.\n다음 할 일: Git을 먼저 설치한 뒤 `collie init`을 다시 실행하세요.\n  - macOS: 터미널에서 `xcode-select --install`\n  - Windows / 기타: https://git-scm.com/downloads',
      initNotGitPrompt:
        '이 폴더에는 아직 Git 기록이 없습니다. Collie를 쓰려면 Git을 시작해야 합니다. 지금 시작할까요?',
      initGitignorePrompt:
        '`.gitignore` 파일이 없습니다. `node_modules/`, `.env`, 빌드 폴더(`dist/`, `.next/`, `coverage/`)를 제외하는 `.gitignore`를 함께 만들까요?',
      initNotGitDeclined:
        'Git을 시작하지 않아 아무 파일도 만들지 않았습니다.\n다음 할 일: 프로젝트 폴더에서 `git init` 후 `collie init`을 다시 실행하세요.',
      initGitCreated: '✓ 이 폴더에서 Git 기록을 시작했습니다.',
      initGitignoreCreated:
        '✓ `node_modules/`, `.env`, 빌드 폴더(`dist/`, `.next/`, `coverage/`)가 제외된 `.gitignore`를 만들었습니다.',
      initSelectCheckPrompt:
        '빠른 타입 검사 대신 아래 명령을 자동 검사로 쓸까요? (최대 60초 제한)',
      initSelectCheckSkip: '자동 검사 설정 안 함 (직접 실행해서 확인)',
      initSuggestedChecksHeader: '   사용 가능한 검사 후보:',
      initSuggestedChecksHint: (cmd: string) =>
        `   설정하려면: collie init --check-command "${cmd}"`,
      noCheckNotice: '자동 검사 없음 — 직접 실행해서 확인하세요.',
      prePushInstalled: (hookPath: string) => `   안전장치: Git pre-push 훅 ✓ 설치 완료 -> ${hookPath}`,
      prePushUpdated: (hookPath: string) => `   안전장치: Git pre-push 훅 ✓ 연결 갱신됨 -> ${hookPath}`,
      prePushAlreadyInstalled: (hookPath: string) =>
        `   안전장치: Git pre-push 훅 (이미 연결됨) -> ${hookPath}`,
      prePushSkippedHooksPath: (hooksPath: string) =>
        `   안전장치: core.hooksPath(${hooksPath})가 이미 설정되어 있어 pre-push 훅을 덮어쓰지 않고 건너뛰었습니다.`,
      prePushSkippedExisting: (hookPath: string) =>
        `   안전장치: 기존 pre-push 훅(${hookPath})이 있어 덮어쓰지 않고 건너뛰었습니다.`,
      prePushSecretHeader: '⛔ push를 막았습니다: 올리려는 커밋 기록에 민감한 파일이나 키로 보이는 값이 있습니다.',
      prePushSecretNext:
        '다음 할 일: 중간 커밋에서 지웠더라도 Git 기록에 남아 있습니다. 해당 키를 즉시 폐기·재발급하고 커밋 기록에서 제거한 뒤 다시 push하세요. (키 원문은 보안상 출력하지 않았습니다.)',
      prePushSecretKind: (kind: string) => {
        switch (kind) {
          case 'env_file':
            return '.env 설정 파일';
          case 'private_key_file':
            return '개인 키 파일';
          case 'private_key':
            return '개인 키 블록(PRIVATE KEY)';
          case 'ai_api_key':
            return 'AI API 키(sk-...)';
          case 'google_api_key':
            return 'Google/Gemini API 키(AIza...)';
          case 'github_token':
            return 'GitHub 토큰';
          case 'aws_access_key':
            return 'AWS Access Key ID';
          case 'slack_token':
            return 'Slack 토큰';
          case 'stripe_live_key':
            return 'Stripe 라이브 시크릿 키';
          default:
            return kind;
        }
      },
      prePushForceHeader: '⛔ push를 막았습니다: 원격 기록을 덮어쓰는 강제 push(non-fast-forward)입니다.',
      prePushForceNext:
        '다음 할 일: 먼저 `git pull`로 원격 변경을 받아 합친 뒤 일반 `git push`를 실행하세요.',
      prePushUnknownRemoteHeader:
        '⛔ push를 막았습니다: 원격 브랜치의 이전 커밋 기록이 로컬에 없어 덮어쓰기 여부를 확인할 수 없습니다.',
      prePushUnknownRemoteNext:
        '다음 할 일: 먼저 `git fetch`로 원격 기록을 받아온 뒤 다시 push하세요.',
      prePushDeleteHeader: (remoteRef: string) =>
        `⛔ push를 막았습니다: 원격 브랜치 삭제(${remoteRef})가 요청되었습니다.`,
      prePushDeleteNext:
        '다음 할 일: 정말 삭제해야 한다면 아래 건너뛰기 방법을 확인하고 직접 실행하세요.',
      prePushFailWarnHeader: (remoteRef: string, shortSha: string, label: string) =>
        `⚠ 경고: 올리려는 커밋(${remoteRef} @ ${shortSha})의 마지막 자동 검사(${label})가 실패(FAIL) 상태입니다. push는 계속 진행합니다.`,
      prePushFailWarnNext:
        '다음 할 일: `collie status`로 실패 원인을 확인하고, 필요하면 고친 뒤 다시 push하세요.',
      prePushSkipAndDisableHint: (hookPath: string) =>
        `참고: 이번만 건너뛰기 \`git push --no-verify\` · 영구 끄기 \`${hookPath}\` 삭제 (재설치 안 함: \`collie init --no-pre-push\`)`,
    };
  }

  return {
    notInitialized:
      'Collie is not initialized in this repository.\nNext step: Run `collie init` to enable automatic snapshots.',
    initDone: (repoId: string) => `🐕 Collie initialized (repo id: ${repoId})`,
    initStorage: (dir: string) => `   Storage: ${dir}`,
    initCheck: (cmd: string, status: string) => `   Check:   ${cmd} (${status})`,
    initNextStep:
      '   Next step: Work with your AI agent as usual. Run `collie status` to inspect snapshots or `collie rewind` to recover.',
    hookAlreadyInstalled: '(already installed)',
    hookUpdated: '✓ updated',
    hookInstalled: '✓ installed',
    statusNoSnapshots:
      'No snapshots yet.\nNext step: Run `collie save "checkpoint"` or start an AI turn to capture your first snapshot.',
    statusBrokenHooks: (names: string) =>
      `Broken hook(s): ${names} — run 'collie init' to repair`,
    statusNoHooks: "No agent hooks active — run 'collie init' to enable auto-capture",
    statusNoSnapshotsWarn: 'No snapshots captured yet',
    statusUncapturedEdits: (id: number) => `Uncaptured local edits since #${id}`,
    statusSynced: (hookSummary: string, id: number) =>
      `✓ ${hookSummary} | Working tree synced with #${id}`,
    statusNextTip: 'Next step: Save now with `collie save` or recover with `collie rewind`.',
    saveDone: (line: string) => `Saved snapshot ${line}`,
    saveNextStep: '  Next step: You can return here anytime with `collie rewind`.',
    rewindNoSnapshots:
      'No snapshots available to rewind.\nNext step: Run `collie save` first to capture a restore point.',
    rewindSnapshotNotFound: (id: string) =>
      `Snapshot #${id} was not found.\nNext step: Run \`collie status\` to see available snapshot IDs.`,
    rewindPromptPick: 'Which moment do you want to return to?',
    rewindCancelled: 'Rewind cancelled. No files were changed.',
    rewindDryRunHeader: (id: number) => `Dry-run rewind to #${id}:`,
    rewindDryRunRestore: (files: string) => `  Files to restore:   ${files}`,
    rewindDryRunRecreate: (files: string) => `  Files to recreate:  ${files}`,
    rewindDryRunProtected: '  Protected (modified in commits after snapshot):',
    rewindDryRunUntracked: (files: string) => `  Newer untracked (preserved): ${files}`,
    rewindDone: (count: number, id: number) =>
      `✓ Restored ${count} file(s) from #${id} (no Git commits created).`,
    rewindSkippedCommitted: 'ℹ Skipped files modified in commits after that snapshot:',
    rewindSkippedCommittedNext:
      '  Pass --include-committed if you intentionally want to restore their working-tree contents.',
    rewindStaleStaged: (files: string) =>
      `⚠ Staged changes in .git/index still hold an older/broken version of: ${files}`,
    rewindStaleStagedNext: (files: string) => `  Run: git reset HEAD -- ${files}`,
    rewindRecheck: (status: string) => `Recheck: ${status}`,
    rewindSuspectNewFiles: (files: string) =>
      `⚠ Newer untracked files may be causing the failure: ${files}`,
    rewindUnrelatedFiles: (files: string) => `  Unrelated newer files will stay untouched: ${files}`,
    rewindQuarantineConfirm: (files: string) =>
      `Move ${files} to reversible quarantine and recheck?`,
    rewindQuarantinedDone: (files: string, status: string) =>
      `✓ Quarantined ${files} -> Recheck: ${status}`,
    rewindUndoHint: 'Next step: Undo anytime with `collie undo`.',
    rewindInterrupted: (startedAt: string, preId: number, targetId: number) =>
      `⚠ Detected interrupted rewind from ${startedAt} (pre_rewind #${preId} -> target #${targetId}).`,
    rewindInterruptedNext:
      '  Run `collie undo` to roll back cleanly, or proceed to complete restoration.',
    undoNoPrevious:
      'No previous rewind found to undo.\nNext step: Run `collie status` to view available snapshots.',
    undoDone: (
      preId: number,
      restored: number,
      unquarantined: number,
      moved: number,
      preUndoId: number,
    ) =>
      `✓ Undid rewind using pre_rewind #${preId} (${restored} restored, ${unquarantined} unquarantined, ${moved} moved to quarantine; pre-undo backup #${preUndoId}).`,
    undoMovedRecreated: '  Moved rewind-recreated files to quarantine:',
    undoSkippedModified: '  ⚠ Left modified file(s) in place (edited after rewind):',
    undoSkippedQuarantined:
      '  ⚠ Skipped restoring quarantined file(s) because a file with the same name already exists:',
    undoNextStep: '  Next step: Run `collie status` to verify your workspace.',
    pruneDone: (deleted: number, kept: number, beforeKb: string, afterKb: string) =>
      `✓ Pruned ${deleted} snapshot(s) (kept ${kept}). Disk: ${beforeKb}KB -> ${afterKb}KB`,
    unexpectedErrorNext: 'Next step: Run `collie status` to inspect your repository state.',
    menuPrompt: 'What would you like to do?',
    menuStatus: 'View current status',
    menuSave: 'Save current state now',
    menuRewind: 'Rewind to an earlier moment',
    menuCancelled: 'Cancelled.',
    initHomeDirBlocked:
      'Collie cannot be initialized in your home directory.\nNext step: Move into your project folder (`cd my-project`) and run `collie init` there.',
    initGitMissing:
      'Git is not installed on this machine, so Collie cannot initialize yet.\nNext step: Install Git first, then run `collie init` again.\n  - macOS: run `xcode-select --install`\n  - Windows / Linux: https://git-scm.com/downloads',
    initNotGitPrompt:
      'This folder is not a Git repository yet. Collie needs Git to track files. Initialize Git here now?',
    initGitignorePrompt:
      'No `.gitignore` found. Create one excluding `node_modules/`, `.env`, and build folders (`dist/`, `.next/`, `coverage/`)?',
    initNotGitDeclined:
      'Cancelled — nothing was created.\nNext step: Run `git init` inside your project folder, then run `collie init` again.',
    initGitCreated: '✓ Initialized Git repository in this folder.',
    initGitignoreCreated:
      '✓ Created `.gitignore` excluding `node_modules/`, `.env`, and build folders (`dist/`, `.next/`, `coverage/`).',
    initSelectCheckPrompt:
      'No fast typecheck found. Use one of these scripts as your automatic check? (60s timeout)',
    initSelectCheckSkip: 'Skip automatic check (verify manually)',
    initSuggestedChecksHeader: '   Available check candidates:',
    initSuggestedChecksHint: (cmd: string) =>
      `   To enable one, run: collie init --check-command "${cmd}"`,
    noCheckNotice: 'No automatic check — run your app manually to verify.',
    prePushInstalled: (hookPath: string) => `   Safety:  Git pre-push hook ✓ installed -> ${hookPath}`,
    prePushUpdated: (hookPath: string) => `   Safety:  Git pre-push hook ✓ updated -> ${hookPath}`,
    prePushAlreadyInstalled: (hookPath: string) =>
      `   Safety:  Git pre-push hook (already installed) -> ${hookPath}`,
    prePushSkippedHooksPath: (hooksPath: string) =>
      `   Safety:  Skipped Git pre-push hook because core.hooksPath is already set (${hooksPath}).`,
    prePushSkippedExisting: (hookPath: string) =>
      `   Safety:  Skipped Git pre-push hook because an existing hook was found (${hookPath}).`,
    prePushSecretHeader: '⛔ Push blocked: commits being pushed contain sensitive file(s) or secret-like value(s).',
    prePushSecretNext:
      'Next step: Even if deleted in a later commit, secrets remain in Git history. Revoke/rotate exposed keys, remove them from commit history, and push again. (Secret values are never printed.)',
    prePushSecretKind: (kind: string) => {
      switch (kind) {
        case 'env_file':
          return '.env file';
        case 'private_key_file':
          return 'private key file';
        case 'private_key':
          return 'private key block (PRIVATE KEY)';
        case 'ai_api_key':
          return 'AI API key (sk-...)';
        case 'google_api_key':
          return 'Google/Gemini API key (AIza...)';
        case 'github_token':
          return 'GitHub token';
        case 'aws_access_key':
          return 'AWS Access Key ID';
        case 'slack_token':
          return 'Slack token';
        case 'stripe_live_key':
          return 'Stripe live secret key';
        default:
          return kind;
      }
    },
    prePushForceHeader: '⛔ Push blocked: this would overwrite remote history (force push / non-fast-forward).',
    prePushForceNext:
      'Next step: Run `git pull` to integrate remote changes, then run a regular `git push`.',
    prePushUnknownRemoteHeader:
      '⛔ Push blocked: remote commit history is missing locally, so Collie cannot verify it is safe to push.',
    prePushUnknownRemoteNext:
      'Next step: Run `git fetch` to update remote history, then push again.',
    prePushDeleteHeader: (remoteRef: string) =>
      `⛔ Push blocked: deleting remote ref (${remoteRef}) is blocked by Collie safety hook.`,
    prePushDeleteNext:
      'Next step: If you truly intend to delete this remote ref, use the skip option below.',
    prePushFailWarnHeader: (remoteRef: string, shortSha: string, label: string) =>
      `⚠ Warning: the latest automatic check (${label}) for ${remoteRef} @ ${shortSha} is FAIL. Push will continue.`,
    prePushFailWarnNext:
      'Next step: Run `collie status` to review the failure and fix it when ready.',
    prePushSkipAndDisableHint: (hookPath: string) =>
      `Tip: Skip once with \`git push --no-verify\` · Disable by deleting \`${hookPath}\` (skip on init with \`collie init --no-pre-push\`).`,
  };
}

export function formatFriendlyCliError(
  err: unknown,
  locale: CollieLocale = detectLocale(),
): string {
  const msg = getMessages(locale);
  const raw = err instanceof Error ? err.message : String(err);

  const missingSnap = /^Snapshot #(\d+) not found\.?$/i.exec(raw.trim());
  if (missingSnap?.[1]) {
    return msg.rewindSnapshotNotFound(missingSnap[1]);
  }
  if (/not initialized/i.test(raw)) {
    return msg.notInitialized;
  }
  if (/No previous rewind/i.test(raw)) {
    return msg.undoNoPrevious;
  }
  return `${raw}\n${msg.unexpectedErrorNext}`;
}
