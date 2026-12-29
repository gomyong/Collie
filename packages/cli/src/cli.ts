import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import { Command } from 'commander';
import type { SupportedAgent } from '@collie-dev/shared';
import { loadConfig } from './config/config.js';
import { initRepository, prepareNonGitDirForInit } from './commands/init.js';
import { promptMainMenu, shouldShowInteractiveMenu } from './commands/menu.js';
import {
  formatPrBriefMarkdown,
  generatePrBrief,
  postPrBriefWithGh,
} from './commands/pr-brief.js';
import { listRewindTimeline, selectDefaultRewindTarget } from './commands/rewind.js';
import { saveManualCheckpoint } from './commands/save.js';
import {
  formatRelativeTime,
  formatRewindPickerLabel,
  formatSnapshotDetailLines,
  formatSnapshotTimelineLine,
  getStatusReport,
} from './commands/status.js';
import { CollieDb } from './db/sqlite.js';
import { findInitializedRepoPaths } from './git/paths.js';
import { runPrePushCheck } from './git/pre-push.js';
import {
  executeRewind,
  executeUndo,
  identifySuspectUntrackedFiles,
  planRewind,
  quarantineUntrackedFiles,
  readRewindJournal,
} from './git/rewind.js';
import { pruneSnapshots, writeWorkingTreeSnapshot } from './git/store.js';
import { handleHookInvocation } from './hooks/handler.js';
import { listHookAdapters } from './hooks/registry.js';
import { detectLocale, formatFriendlyCliError, getMessages } from './i18n/messages.js';
import { startFallbackWatcher } from './watcher/fs.js';
import { runCheckForSnapshot } from './watcher/runner.js';

function parseStrictPositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    console.error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
    process.exit(1);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    console.error(`Invalid ${flagName} value "${raw}": expected an integer >= 1.`);
    process.exit(1);
  }
  return value;
}

function parseStrictNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    console.error(`Invalid ${flagName} value "${raw}": expected a non-negative integer.`);
    process.exit(1);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    console.error(`Invalid ${flagName} value "${raw}": expected an integer >= 0.`);
    process.exit(1);
  }
  return value;
}

function parseAgentsList(raw: string): SupportedAgent[] {
  const valid = new Set(listHookAdapters().map((a) => a.agent));
  const requested = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    console.error(`Invalid --agents value "${raw}": provide at least one agent (${[...valid].join(', ')}).`);
    process.exit(1);
  }
  const invalid = requested.filter((a) => !valid.has(a as SupportedAgent));
  if (invalid.length > 0) {
    console.error(
      `Unknown agent(s): ${invalid.join(', ')}. Supported agents: ${[...valid].join(', ')}.`,
    );
    process.exit(1);
  }
  return requested as SupportedAgent[];
}

const program = new Command();

program
  .name('collie')
  .description('Zero-ceremony pre-prompt snapshots, honest checks, and commit-free safe rewind')
  .version('0.3.0');

program
  .command('init')
  .description('Enable Collie for this repo (and all its worktrees) and install agent lifecycle hooks')
  .option('--no-hooks', 'Skip installing global agent hooks')
  .option('--no-pre-push', 'Skip installing the Git pre-push safety hook')
  .option('--agents <list>', 'Comma-separated agents to configure (claude,antigravity,codex,copilot,grok-build)')
  .option('--no-check', 'Skip initial baseline check run')
  .option('--check-command <cmd>', 'Explicit automatic check command (e.g. "npm run build")')
  .action(
    async (opts: { hooks: boolean; prePush: boolean; agents?: string; check: boolean; checkCommand?: string }) => {
    const msg = getMessages(detectLocale());
    const agents = opts.agents ? parseAgentsList(opts.agents) : undefined;
    const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let checkCommandOverride: string | undefined;
    let checkLabelOverride: string | undefined;
    if (opts.checkCommand !== undefined) {
      const trimmed = opts.checkCommand.trim();
      if (!trimmed) {
        console.error('Invalid --check-command value: command cannot be empty.');
        process.exit(1);
      }
      checkCommandOverride = trimmed;
      checkLabelOverride = trimmed.replace(/^npm\s+run\s+/, '').split(/\s+/)[0] || 'check';
    }

    const prep = await prepareNonGitDirForInit({
      cwd: process.cwd(),
      confirmGitInit: isInteractive
        ? async () => {
            const ok = await p.confirm({ message: msg.initNotGitPrompt, initialValue: true });
            return !p.isCancel(ok) && ok === true;
          }
        : undefined,
      confirmGitignore: isInteractive
        ? async () => {
            const ok = await p.confirm({ message: msg.initGitignorePrompt, initialValue: true });
            return !p.isCancel(ok) && ok === true;
          }
        : undefined,
    });

    if (prep.status === 'git_missing') {
      console.error(msg.initGitMissing);
      process.exit(1);
    }
    if (prep.status === 'blocked_home') {
      console.error(msg.initHomeDirBlocked);
      process.exit(1);
    }
    if (prep.status === 'declined') {
      console.error(msg.initNotGitDeclined);
      process.exit(1);
    }
    if (prep.status === 'initialized_git') {
      console.log(msg.initGitCreated);
      if (prep.createdGitignore) {
        console.log(msg.initGitignoreCreated);
      }
    }

    const result = await initRepository({
      cwd: process.cwd(),
      installHooks: opts.hooks,
      installPrePush: opts.prePush,
      agents,
      checkCommandOverride,
      checkLabelOverride,
      runBaselineCheck: opts.check,
      selectSuggestedCheck: isInteractive
        ? async (candidates) => {
            const picked = await p.select<string>({
              message: msg.initSelectCheckPrompt,
              options: [
                ...candidates.map((c) => ({
                  value: c.command,
                  label: `${c.command}`,
                  hint: c.label,
                })),
                { value: '__skip__', label: msg.initSelectCheckSkip },
              ],
            });
            if (p.isCancel(picked) || picked === '__skip__') {
              return null;
            }
            return candidates.find((c) => c.command === picked) ?? null;
          }
        : undefined,
    });

    console.log(msg.initDone(result.paths.repoId));
    console.log(msg.initStorage(result.paths.repoDataDir));
    console.log(
      result.config.checkCommand
        ? msg.initCheck(result.config.checkCommand, result.baselineStatus)
        : `   ℹ ${msg.noCheckNotice}`,
    );
    if (!result.config.checkCommand && result.suggestedChecks.length > 0) {
      console.log(msg.initSuggestedChecksHeader);
      for (const candidate of result.suggestedChecks) {
        console.log(`     - ${candidate.command} (${candidate.label})`);
      }
      console.log(msg.initSuggestedChecksHint(result.suggestedChecks[0]!.command));
    }
    if (result.inferredWarning) {
      console.log(`   ⚠ ${result.inferredWarning}`);
    }
    if (result.npxWarning) {
      console.log(`   ⚠ ${result.npxWarning}`);
    }
    for (const h of result.hookResults) {
      if (h.error) {
        console.error(`   ⚠ Hook (${h.displayName}): ${h.error}`);
        continue;
      }
      const stateLabel = h.alreadyInstalled
        ? msg.hookAlreadyInstalled
        : h.updated
          ? msg.hookUpdated
          : msg.hookInstalled;
      console.log(`   Hook:    ${h.displayName} ${stateLabel} -> ${h.configPath}`);
      if (h.notice) console.log(`            ℹ ${h.notice}`);
    }
    if (result.prePushResult) {
      const pr = result.prePushResult;
      if (pr.status === 'installed') {
        console.log(msg.prePushInstalled(pr.hookPath));
      } else if (pr.status === 'updated') {
        console.log(msg.prePushUpdated(pr.hookPath));
      } else if (pr.status === 'already_installed') {
        console.log(msg.prePushAlreadyInstalled(pr.hookPath));
      } else if (pr.status === 'skipped_hooks_path') {
        console.log(msg.prePushSkippedHooksPath(pr.hooksPath ?? pr.hookPath));
      } else if (pr.status === 'skipped_existing') {
        console.log(msg.prePushSkippedExisting(pr.hookPath));
      }
    }
    console.log(msg.initNextStep);
  });

program
  .command('status')
  .description('Show hook health and recent pre-prompt / verified snapshots')
  .option('-n, --limit <count>', 'Maximum snapshots to display', '15')
  .action(async (opts: { limit: string }) => {
    const locale = detectLocale();
    const msg = getMessages(locale);
    const limit = parseStrictPositiveInt(opts.limit, '--limit');
    let report;
    try {
      report = await getStatusReport(process.cwd(), { limit, locale });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    console.log(report.healthLine);
    if (!report.hasConfiguredCheck) {
      console.log(`ℹ ${msg.noCheckNotice}`);
    }
    console.log('');
    if (report.snapshots.length === 0) {
      console.log(msg.statusNoSnapshots);
      return;
    }
    for (const snap of report.snapshots) {
      console.log(`  ${formatSnapshotTimelineLine(snap, report.hasConfiguredCheck)}`);
      for (const detail of formatSnapshotDetailLines(snap)) {
        console.log(`      ${detail}`);
      }
    }
    console.log('');
    console.log(msg.statusNextTip);
  });

program
  .command('save')
  .alias('checkpoint')
  .description('Capture a manual snapshot with an optional label and run verification')
  .argument('[label]', 'Short description of the current checkpoint')
  .option('--no-check', 'Capture snapshot without running the check command')
  .action(async (label: string | undefined, opts: { check: boolean }) => {
    const msg = getMessages(detectLocale());
    try {
      const { snapshot } = await saveManualCheckpoint(process.cwd(), {
        label,
        runCheck: opts.check,
      });
      console.log(msg.saveDone(formatSnapshotTimelineLine(snapshot)));
      console.log(msg.saveNextStep);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (text.includes('not initialized')) {
        console.error(msg.notInitialized);
      } else {
        console.error(text);
        console.error(msg.unexpectedErrorNext);
      }
      process.exit(1);
    }
  });

program
  .command('rewind')
  .description('Pick a moment (default: pre-prompt timeline) and restore files without creating commits')
  .option('--to <id>', 'Target snapshot ID (skips interactive picker)')
  .option('--note <reason>', '1-line failure note saved for future reference')
  .option('--dry-run', 'Preview file changes without modifying the working tree')
  .option('--include-committed', 'Also restore files modified in intermediate commits after the target snapshot')
  .option('--no-recheck', 'Skip automatic verification after restoring')
  .action(
    async (opts: {
      to?: string;
      note?: string;
      dryRun?: boolean;
      includeCommitted?: boolean;
      recheck: boolean;
    }) => {
      const msg = getMessages(detectLocale());
      const paths = await findInitializedRepoPaths(process.cwd());
      if (!paths) {
        console.error(msg.notInitialized);
        process.exit(1);
      }

      const config = loadConfig(paths);
      const db = CollieDb.open(paths);
      try {
        const journal = readRewindJournal(paths);
        if (journal) {
          console.log(
            msg.rewindInterrupted(
              journal.startedAt,
              journal.preRewindSnapshotId,
              journal.targetSnapshotId,
            ),
          );
          console.log(msg.rewindInterruptedNext);
        }

        let targetId: number | null =
          opts.to !== undefined ? parseStrictPositiveInt(opts.to, '--to') : null;

        if (!targetId) {
          const { promptCheckpoints, allCheckpoints } = listRewindTimeline(db, paths.worktreeId, 20);
          const choices = promptCheckpoints.length > 0 ? promptCheckpoints : allCheckpoints;

          if (choices.length === 0) {
            console.log(msg.rewindNoSnapshots);
            return;
          }

          if (!opts.dryRun && process.stdin.isTTY && process.stdout.isTTY) {
            const hasCheck = Boolean(config.checkCommand);
            const picked = await p.select({
              message: msg.rewindPromptPick,
              options: choices.map((snap) => ({
                value: snap.id,
                label: formatRewindPickerLabel(snap, hasCheck),
                hint: formatRelativeTime(snap.createdAt),
              })),
            });
            if (p.isCancel(picked)) {
              p.cancel(msg.rewindCancelled);
              return;
            }
            targetId = picked;
          } else {
            const currentTree = await writeWorkingTreeSnapshot(paths, config);
            const fallback = selectDefaultRewindTarget(db, paths.worktreeId, currentTree);
            targetId = fallback?.id ?? null;
          }
        }

        if (!targetId) {
          console.error(msg.rewindNoSnapshots);
          process.exit(1);
        }

        const plan = await planRewind(paths, db, config, targetId);

        if (opts.dryRun) {
          console.log(msg.rewindDryRunHeader(plan.targetSnapshot.id));
          console.log(msg.rewindDryRunRestore(plan.filesToRestore.join(', ') || '(none)'));
          console.log(msg.rewindDryRunRecreate(plan.filesToRecreate.join(', ') || '(none)'));
          if (plan.protectedCommittedFiles.length > 0) {
            console.log(msg.rewindDryRunProtected);
            for (const f of plan.protectedCommittedFiles) {
              console.log(`    - ${f.path} (${f.commitSha.slice(0, 7)} by ${f.commitAuthor}: ${f.commitSubject})`);
            }
          }
          if (plan.newerUntrackedFiles.length > 0) {
            console.log(msg.rewindDryRunUntracked(plan.newerUntrackedFiles.join(', ')));
          }
          return;
        }

        const { result, rewindId } = await executeRewind(paths, db, config, {
          targetSnapshotId: targetId,
          failureNote: opts.note ?? null,
          includeCommitted: Boolean(opts.includeCommitted),
          noRecheck: !opts.recheck,
        });

        console.log(
          msg.rewindDone(
            result.restoredFiles.length + result.recreatedFiles.length,
            result.targetSnapshot.id,
          ),
        );

        if (result.skippedCommittedFiles.length > 0) {
          console.log(msg.rewindSkippedCommitted);
          for (const f of result.skippedCommittedFiles) {
            console.log(`  - ${f.path} (${f.commitSha.slice(0, 7)} by ${f.commitAuthor}: ${f.commitSubject})`);
          }
          console.log(msg.rewindSkippedCommittedNext);
        }

        if (result.staleStagedFiles.length > 0) {
          console.log(msg.rewindStaleStaged(result.staleStagedFiles.join(', ')));
          console.log(msg.rewindStaleStagedNext(result.staleStagedFiles.join(' ')));
        }

        if (result.recheckStatus) {
          console.log(msg.rewindRecheck(result.recheckStatus));
          if (result.recheckStatus === 'FAIL' && result.preservedUntrackedFiles.length > 0) {
            const { suspects, others } = identifySuspectUntrackedFiles(
              result.recheckOutput,
              result.preservedUntrackedFiles,
            );
            const candidates = suspects.length > 0 ? suspects : result.preservedUntrackedFiles;
            console.log(msg.rewindSuspectNewFiles(candidates.join(', ')));
            if (others.length > 0) {
              console.log(msg.rewindUnrelatedFiles(others.join(', ')));
            }

            if (process.stdin.isTTY && process.stdout.isTTY) {
              const confirm = await p.confirm({
                message: msg.rewindQuarantineConfirm(candidates.join(', ')),
                initialValue: true,
              });
              if (!p.isCancel(confirm) && confirm) {
                const qRes = await quarantineUntrackedFiles(paths, db, config, rewindId, candidates);
                console.log(
                  msg.rewindQuarantinedDone(
                    qRes.quarantinedFiles.map((q) => q.originalPath).join(', '),
                    qRes.recheckStatus ?? 'DONE',
                  ),
                );
              }
            }
          }
        } else if (!config.checkCommand) {
          console.log(`ℹ ${msg.noCheckNotice}`);
        }

        console.log(msg.rewindUndoHint);
      } finally {
        db.close();
      }
    },
  );

program
  .command('undo')
  .description('Undo the most recent rewind (restores pre_rewind snapshot and any quarantined files)')
  .action(async () => {
    const msg = getMessages(detectLocale());
    const paths = await findInitializedRepoPaths(process.cwd());
    if (!paths) {
      console.error(msg.notInitialized);
      process.exit(1);
    }
    const db = CollieDb.open(paths);
    try {
      const undone = await executeUndo(paths, db, loadConfig(paths));
      console.log(
        msg.undoDone(
          undone.preRewindSnapshot.id,
          undone.restoredFiles.length,
          undone.restoredQuarantinedFiles.length,
          undone.quarantinedRecreatedFiles.length,
          undone.preUndoSnapshotId,
        ),
      );
      if (undone.quarantinedRecreatedFiles.length > 0) {
        console.log(msg.undoMovedRecreated);
        for (const q of undone.quarantinedRecreatedFiles) {
          console.log(`    - ${q.originalPath} -> ${q.quarantinePath}`);
        }
      }
      const allSkippedModified = [
        ...undone.skippedModifiedRestoredFiles,
        ...undone.skippedModifiedRecreatedFiles,
      ];
      if (allSkippedModified.length > 0) {
        console.log(msg.undoSkippedModified);
        for (const f of allSkippedModified) {
          console.log(`    - ${f}`);
        }
      }
      if (undone.skippedQuarantinedFiles.length > 0) {
        console.log(msg.undoSkippedQuarantined);
        for (const q of undone.skippedQuarantinedFiles) {
          console.log(`    - ${q.originalPath} (${q.quarantinePath})`);
        }
      }
      console.log(msg.undoNextStep);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (text.includes('No previous rewind')) {
        console.error(msg.undoNoPrevious);
      } else {
        console.error(text);
        console.error(msg.unexpectedErrorNext);
      }
      process.exit(1);
    } finally {
      db.close();
    }
  });

async function readStdinAsync(timeoutMs = 2_000): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.once('end', done);
    process.stdin.once('error', done);
    process.stdin.resume();
  });
}

program
  .command('hook')
  .description('Internal entrypoint invoked by AI agent lifecycle hooks (reads JSON from stdin)')
  .argument('[adapter]', 'Explicit adapter (claude | antigravity | codex | copilot | grok-build)')
  .option('--phase <phase>', 'Hook phase hint (pre_prompt | post_turn)')
  .option('--sync-verify', 'Run post_turn check synchronously instead of detached')
  .action(async (adapter: string | undefined, opts: { phase?: string; syncVerify?: boolean }) => {
    const rawStdin = await readStdinAsync();

    const phaseHint =
      opts.phase === 'pre_prompt' || opts.phase === 'post_turn' ? opts.phase : undefined;

    const outcome = await handleHookInvocation({
      adapterName: adapter as SupportedAgent | undefined,
      phaseHint,
      rawStdin,
      syncVerify: Boolean(opts.syncVerify),
      detachedBin: {
        execPath: process.execPath,
        scriptPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js'),
      },
    });

    process.stdout.write(`${outcome.stdout}\n`);
    process.exit(0);
  });

program
  .command('_verify', { hidden: true })
  .argument('<repoRoot>')
  .argument('<snapshotId>')
  .action(async (repoRoot: string, snapshotIdStr: string) => {
    const paths = await findInitializedRepoPaths(repoRoot);
    if (!paths) return;
    const config = loadConfig(paths);
    const db = CollieDb.open(paths);
    try {
      await runCheckForSnapshot(paths, db, config, Number.parseInt(snapshotIdStr, 10));
    } finally {
      db.close();
    }
  });

program
  .command('_pre-push', { hidden: true })
  .argument('[remoteName]')
  .argument('[remoteUrl]')
  .action(async (remoteName?: string) => {
    const rawStdin = await readStdinAsync(5_000);
    const result = await runPrePushCheck({
      cwd: process.cwd(),
      rawStdin,
      remoteName,
      locale: detectLocale(),
    });
    if (result.output) {
      console.error(result.output);
    }
    if (result.blocked) {
      process.exit(1);
    }
  });

program
  .command('prune')
  .description('Prune old snapshots in ~/.collie/repos/<id>/store.git and reclaim disk space')
  .option('--max <count>', 'Maximum non-protected snapshots to keep')
  .action(async (opts: { max?: string }) => {
    const paths = await findInitializedRepoPaths(process.cwd());
    if (!paths) {
      console.error('Collie is not initialized in this repository.');
      process.exit(1);
    }
    const config = loadConfig(paths);
    const db = CollieDb.open(paths);
    try {
      const res = await pruneSnapshots(paths, db, config, {
        maxSnapshots:
          opts.max !== undefined ? parseStrictNonNegativeInt(opts.max, '--max') : undefined,
      });
      console.log(
        `✓ Pruned ${res.deletedCount} snapshot(s) (kept ${res.keptCount}). Disk: ${(res.bytesBefore / 1024).toFixed(1)}KB -> ${(res.bytesAfter / 1024).toFixed(1)}KB`,
      );
    } finally {
      db.close();
    }
  });

program
  .command('watch')
  .description('Optional fallback file-system watcher for terminal-only workflows without agent hooks')
  .action(async () => {
    const paths = await findInitializedRepoPaths(process.cwd());
    if (!paths) {
      console.error('Collie is not initialized in this repository. Run `collie init` first.');
      process.exit(1);
    }
    const config = loadConfig(paths);
    const handle = startFallbackWatcher(paths, config, (msg) => console.log(`[collie] ${msg}`));
    console.log(`🐕 Watching ${paths.repoRoot} (debounce ${config.debounceMs}ms). Press Ctrl+C to stop.`);
    const shutdown = async () => {
      await handle.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  });

program
  .command('mcp')
  .description('Start the Collie stdio MCP server (read/checkpoint-only by default)')
  .option('--print-config', 'Print copy-pasteable MCP server JSON configuration and exit')
  .action(async (opts: { printConfig?: boolean }) => {
    if (opts.printConfig) {
      const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
      const snippet = {
        mcpServers: {
          collie: {
            command: process.execPath,
            args: [scriptPath, 'mcp'],
          },
        },
      };
      console.log(JSON.stringify(snippet, null, 2));
      return;
    }
    const { startMcpServer } = await import('./mcp/server.js');
    await startMcpServer(process.cwd());
  });

program
  .command('pr-brief')
  .description('Generate an honest, exact tree-hash verified PR summary (opt-in)')
  .option('--base <ref>', 'Base branch or commit ref (auto-detected by default)')
  .option('--no-prompts', 'Omit recorded prompt checkpoints (default)')
  .option('--prompts', 'Include recorded prompt checkpoints in output (opt-in)', false)
  .option('--json', 'Print structured JSON report instead of Markdown')
  .option('--post', 'Post the generated brief as a PR comment via GitHub CLI (`gh`)')
  .option('--pr <number>', 'Target PR number when using --post')
  .action(
    async (opts: {
      base?: string;
      prompts?: boolean;
      json?: boolean;
      post?: boolean;
      pr?: string;
    }) => {
      if (opts.pr && !opts.post) {
        console.error('--pr requires --post.');
        process.exit(1);
      }

      try {
        const includePrompts = opts.prompts === true;
        const report = await generatePrBrief({
          cwd: process.cwd(),
          base: opts.base,
          includePrompts,
        });
        const markdown = formatPrBriefMarkdown(report, { includePrompts });

        if (opts.post) {
          const posted = await postPrBriefWithGh(markdown, {
            cwd: process.cwd(),
            pr: opts.pr,
          });
          if (opts.json) {
            console.log(JSON.stringify({ posted: true, output: posted.stdout, report }, null, 2));
          } else {
            console.log(posted.stdout || 'Posted Collie verification brief to PR.');
          }
          return;
        }

        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }

        process.stdout.write(markdown);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    },
  );

try {
  if (shouldShowInteractiveMenu(process.argv, Boolean(process.stdin.isTTY && process.stdout.isTTY))) {
    const choice = await promptMainMenu(detectLocale());
    if (choice) {
      await program.parseAsync([process.argv[0]!, process.argv[1]!, choice]);
    }
  } else {
    await program.parseAsync();
  }
} catch (err) {
  console.error(formatFriendlyCliError(err, detectLocale()));
  if (process.env.COLLIE_DEBUG === '1' && err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
}
