import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigLoader } from '@search-docs/config';
import { initConfig } from '@search-docs/cli/commands/config/init';
import { detectSystemState } from '../state.js';

let temp: string;
let main: string;
let linked: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

beforeEach(async () => {
  vi.stubEnv('SEARCH_DOCS_CONFIG', '');
  temp = await realpath(await mkdtemp(path.join(tmpdir(), 'search-docs-worktree-')));
  main = path.join(temp, 'main');
  linked = path.join(temp, 'linked');
  await mkdir(main);
  git(main, 'init');
  await writeFile(path.join(main, '.search-docs.json'), JSON.stringify({ project: { name: 'main', root: '.' } }));
  git(main, 'add', '.search-docs.json');
  git(main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
  git(main, 'worktree', 'add', '-b', 'linked', linked);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(temp, { recursive: true, force: true });
});

describe('worktree configuration', () => {
  it('自動探索は linked ではなく main の設定と root を使用する', async () => {
    await writeFile(path.join(linked, '.search-docs.json'), JSON.stringify({ project: { name: 'linked', root: '.' } }));
    const result = await ConfigLoader.resolve({ cwd: linked, traverseUp: false });
    expect(result.projectRoot).toBe(main);
    expect(result.configPath).toBe(path.join(main, '.search-docs.json'));
    expect(result.config.project.name).toBe('main');
    expect(result.config.project.root).toBe(main);
  });

  it('linked 内のサブディレクトリからも main を利用する', async () => {
    const nested = path.join(linked, 'nested');
    await mkdir(nested);
    expect((await ConfigLoader.resolve({ cwd: nested, traverseUp: false })).projectRoot).toBe(main);
  });

  it('linked 内サブディレクトリへの外部 symlink を探索起点にしても main を使う', async () => {
    const docs = path.join(linked, 'docs');
    const alias = path.join(temp, 'alias');
    await mkdir(docs);
    await mkdir(alias);
    await symlink(docs, path.join(alias, 'sub'), 'dir');
    const result = await ConfigLoader.resolve({ cwd: path.join(alias, 'sub'), traverseUp: false });
    expect(result.projectRoot).toBe(main);
    expect(result.configPath).toBe(path.join(main, '.search-docs.json'));
    expect((await detectSystemState(path.join(alias, 'sub'))).projectRoot).toBe(main);
  });

  it('symlink 起点でも明示設定と環境変数の相対基準は元のパスを使う', async () => {
    const docs = path.join(linked, 'docs');
    const alias = path.join(temp, 'alias');
    await mkdir(docs);
    await mkdir(alias);
    await symlink(docs, path.join(alias, 'sub'), 'dir');
    await writeFile(path.join(alias, 'explicit.json'), JSON.stringify({ project: { name: 'explicit' } }));
    await writeFile(path.join(alias, 'env.json'), JSON.stringify({ project: { name: 'env' } }));
    vi.stubEnv('SEARCH_DOCS_CONFIG', '../env.json');
    const explicit = await ConfigLoader.resolve({ cwd: path.join(alias, 'sub'), configPath: '../explicit.json' });
    expect(explicit.configPath).toBe(path.join(alias, 'explicit.json'));
    expect(explicit.config.project.name).toBe('explicit');
    const env = await ConfigLoader.resolve({ cwd: path.join(alias, 'sub') });
    expect(env.configPath).toBe(path.join(alias, 'env.json'));
    expect(env.config.project.name).toBe('env');
  });

  it('symlink 起点で判定不能なら警告し元の起点で設定探索する', async () => {
    const docs = path.join(linked, 'docs');
    const alias = path.join(temp, 'alias');
    await mkdir(docs);
    await mkdir(alias);
    await symlink(docs, path.join(alias, 'sub'), 'dir');
    await writeFile(path.join(docs, '.search-docs.json'), JSON.stringify({ project: { name: 'fallback' } }));
    await writeFile(path.join(linked, '.git'), 'gitdir: /unavailable/search-docs-gitdir\n');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await ConfigLoader.resolve({ cwd: path.join(alias, 'sub'), traverseUp: false });
    expect(result.configPath).toBe(path.join(alias, 'sub', '.search-docs.json'));
    expect(result.projectRoot).toBe(docs);
    expect(result.config.project.name).toBe('fallback');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('separate index'));
  });

  it('通常プロジェクトへの symlink では元の起点で設定探索する', async () => {
    const project = path.join(temp, 'ordinary');
    const alias = path.join(temp, 'alias');
    await mkdir(project);
    git(project, 'init');
    await mkdir(path.join(project, 'docs'));
    await writeFile(path.join(project, 'docs', '.search-docs.json'), '{}');
    await mkdir(alias);
    await symlink(path.join(project, 'docs'), path.join(alias, 'sub'), 'dir');
    const result = await ConfigLoader.resolve({ cwd: path.join(alias, 'sub'), traverseUp: false });
    expect(result.configPath).toBe(path.join(alias, 'sub', '.search-docs.json'));
    expect(result.projectRoot).toBe(path.join(project, 'docs'));
  });

  it('.git の相対 gitdir も linked 側を基準に解決する', async () => {
    const marker = path.join(linked, '.git');
    const gitdir = (await readFile(marker, 'utf8')).trim().replace(/^gitdir: /, '');
    await writeFile(marker, `gitdir: ${path.relative(linked, gitdir)}\n`);
    expect((await ConfigLoader.resolve({ cwd: linked, traverseUp: false })).projectRoot).toBe(main);
  });

  it('明示設定と環境変数は元の起点を基準にし、明示設定が優先される', async () => {
    await writeFile(path.join(linked, 'explicit.json'), JSON.stringify({ project: { name: 'explicit' } }));
    vi.stubEnv('SEARCH_DOCS_CONFIG', '.search-docs.json');
    const explicit = await ConfigLoader.resolve({ cwd: linked, configPath: 'explicit.json' });
    expect(explicit.projectRoot).toBe(linked);
    expect(explicit.config.project.name).toBe('explicit');
    const env = await ConfigLoader.resolve({ cwd: linked });
    expect(env.projectRoot).toBe(linked);
    expect(env.configPath).toBe(path.join(linked, '.search-docs.json'));
    await mkdir(path.join(linked, '.search-docs'));
    await writeFile(path.join(linked, '.search-docs/config.json'), JSON.stringify({ project: { root: 'nested' } }));
    const nestedConfig = await ConfigLoader.resolve({ cwd: linked, configPath: '.search-docs/config.json' });
    expect(nestedConfig.projectRoot).toBe(path.join(linked, 'nested'));
  });

  it('main が未設定なら MCP init の対象も main になる', async () => {
    await rm(path.join(main, '.search-docs.json'));
    const result = await detectSystemState(linked);
    expect(result.state).toBe('NOT_CONFIGURED');
    expect(result.projectRoot).toBe(main);
    await initConfig({ cwd: result.projectRoot });
    const refreshed = await detectSystemState(linked);
    expect(refreshed.state).toBe('RUNNING');
    expect(refreshed.projectRoot).toBe(main);
    expect(refreshed.configPath).toBe(path.join(main, '.search-docs/config.json'));
  });

  it('gitdir を読めない場合は警告して linked の従来動作に戻る', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await writeFile(path.join(linked, '.git'), 'gitdir: /unavailable/search-docs-gitdir\n');
    const result = await ConfigLoader.resolve({ cwd: linked, traverseUp: false });
    expect(result.projectRoot).toBe(linked);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/Cannot resolve main worktree.*separate index/));
  });

  it('不整合な逆参照は警告して従来動作に戻る', async () => {
    const gitdir = (await readFile(path.join(linked, '.git'), 'utf8')).trim().replace(/^gitdir: /, '');
    await writeFile(path.join(gitdir, 'gitdir'), path.join(main, '.git'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await ConfigLoader.resolve({ cwd: linked, traverseUp: false })).projectRoot).toBe(linked);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('backlink'));
  });

  it('submodule のような commondir のない gitdir は別プロジェクトのままにする', async () => {
    const project = path.join(temp, 'separate-project');
    const gitdir = path.join(temp, 'separate-gitdir');
    await mkdir(project);
    await mkdir(gitdir);
    await writeFile(path.join(project, '.git'), `gitdir: ${gitdir}\n`);
    await writeFile(path.join(project, '.search-docs.json'), '{}');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await ConfigLoader.resolve({ cwd: project, traverseUp: false })).projectRoot).toBe(project);
    expect(warning).not.toHaveBeenCalled();
  });

  it('bare repository の linked worktree は親を main と誤認せず警告する', async () => {
    const parent = path.join(temp, 'bare-parent');
    const bare = path.join(parent, '.git');
    const bareLinked = path.join(temp, 'bare-linked');
    await mkdir(parent);
    git(temp, 'clone', '--bare', main, bare);
    git(temp, '--git-dir', bare, 'worktree', 'add', '-b', 'bare-linked', bareLinked);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await ConfigLoader.resolve({ cwd: bareLinked, traverseUp: false })).projectRoot).toBe(bareLinked);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('bare repository'));
  });

  it('通常の Git プロジェクトと Git 以外のプロジェクトは変更しない', async () => {
    const ordinary = path.join(temp, 'ordinary');
    await mkdir(ordinary);
    await writeFile(path.join(ordinary, '.search-docs.json'), '{}');
    expect((await ConfigLoader.resolve({ cwd: ordinary })).projectRoot).toBe(ordinary);
    git(ordinary, 'init');
    expect((await ConfigLoader.resolve({ cwd: ordinary })).projectRoot).toBe(ordinary);
  });
});
