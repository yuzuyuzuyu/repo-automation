import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createSync, entriesSync } from 'tar';
import { parse } from 'yaml';
import { getConfig } from 'renovate/dist/config/defaults.js';
import { GlobalConfig } from 'renovate/dist/config/global.js';
import { init as initLogger } from 'renovate/dist/logger/index.js';
import { getManagers, extractPackageFile } from 'renovate/dist/modules/manager/index.js';
import { getDatasources } from 'renovate/dist/modules/datasource/index.js';
import { init as initMemory } from 'renovate/dist/util/cache/memory/index.js';
import { getFile, initRepo, branchExists } from 'renovate/dist/util/git/index.js';
import { lookupUpdates } from 'renovate/dist/workers/repository/process/lookup/index.js';
import { getUpdatedPackageFiles } from 'renovate/dist/workers/repository/update/branch/get-updated.js';
import { collectionManager, verifySource } from '../src/ansible_collections.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collections-'));
const repo = path.join(directory, 'base');
const localDir = path.join(directory, 'checkout');
fs.mkdirSync(repo);
fs.mkdirSync(localDir);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const packageFile = 'requirements.yml';
const lock = 'requirements.collections.sha256';
const manager = 'ansible-galaxy';
const manifest = [
  'collections:',
  '  - name: community.docker',
  '    version: "==5.4.0"',
  '  - name: community.general',
  '    version: "==13.5.0"',
  '  - name: community.library_inventory_filtering_v1',
  '    version: "==1.1.5"',
].join('\n') + '\n';
const old = ['community.docker-5.4.0', 'community.general-13.5.0', 'community.library_inventory_filtering-1.1.5']
  .map(s => 'a'.repeat(64) + '  ' + s + '.tar.gz\n').join('');

try {
  // Generate a real archive and verify the Git object IDs independently of the adapter.
  const prefix = 'community.docker-5.4.2';
  fs.mkdirSync(path.join(directory, prefix));
  const metadata = 'namespace: community\nname: docker\nversion: 5.4.2\n';
  fs.writeFileSync(path.join(directory, prefix, 'galaxy.yml'), metadata);
  const archive = gzipSync(Buffer.concat([...createSync({ cwd: directory }, [prefix])]));
  const sha = execFileSync('git', ['hash-object', '--stdin'], { input: metadata, encoding: 'utf8' }).trim();
  const tree = { truncated: false, tree: [{ path: 'galaxy.yml', type: 'blob', mode: '100644', sha }] };
  const verify = () => verifySource(archive, tree, 'community.docker', '5.4.2', { entriesSync, parse });
  assert.equal(verify(), createHash('sha256').update(archive).digest('hex'));
  tree.tree[0].sha = '0'.repeat(40);
  assert.throws(verify, /mismatch/);
  tree.truncated = true;
  assert.throws(verify, /Incomplete/);

  // Drive the pinned engine's real extraction, lookup, auto-replace and artifact pipeline.
  process.env.LOG_LEVEL = 'warn';
  await initLogger();
  initMemory();
  const defaults = getConfig();
  GlobalConfig.set({ ...defaults, localDir, cacheDir: directory });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, packageFile), manifest);
  fs.writeFileSync(path.join(repo, lock), old);
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'pins');
  await initRepo({ url: repo, defaultBranch: 'main', fullClone: true });
  const managers = getManagers();
  const original = managers.get(manager);
  const requests = [];
  const adapter = collectionManager(original, {
    parse, getFile, branchExists, checksum(name, version) {
      requests.push([name, version]);
      return 'b'.repeat(64);
    },
  });
  managers.set(manager, adapter);
  const { deps } = await extractPackageFile(manager, manifest, packageFile, {});
  assert.equal(deps[2].packageName, 'ansible-collections/community.library_inventory_filtering');
  assert.equal(adapter.extractPackageFile(manifest, 'other/requirements.yml').deps[0].datasource, 'galaxy-collection');
  const datasource = getDatasources().get('github-releases');
  const updates = [['5.4.0', '5.4.2'], ['13.5.0', '13.5.2']];
  const upgrades = [];
  for (const [depIndex, versions] of updates.entries()) {
    const dep = deps[depIndex];
    datasource.getReleases = async () => ({ releases: [...versions, '99.0.0'].map(version => ({
      version, releaseTimestamp: (version === '99.0.0' ? new Date() : new Date(Date.now() - 30 * 86400000)).toISOString(),
    })) });
    const cfg = { ...defaults, ...dep, depIndex, packageFile, manager, rangeStrategy: 'pin',
      minimumReleaseAge: '3 days', internalChecksFilter: 'strict' };
    const { val } = (await lookupUpdates(cfg)).unwrap();
    const update = val.updates.find(u => u.newVersion === versions[1]);
    assert.equal(update?.newValue, '==' + versions[1]);
    assert.equal(val.updates.find(u => u.newVersion === '99.0.0')?.pendingChecks, true);
    assert(!update.pendingChecks);
    upgrades.push({ ...cfg, ...update });
  }
  const config = { ...defaults, upgrades, baseBranch: 'main', branchName: 'renovate/collections' };
  const result = await getUpdatedPackageFiles(config);
  assert.deepEqual(result.artifactErrors, []);
  assert.deepEqual(requests, [['community.docker', '5.4.2'], ['community.general', '13.5.2']]);
  assert.equal(result.updatedPackageFiles[0].contents, manifest.replace('5.4.0', '5.4.2').replace('13.5.0', '13.5.2'));
  assert.deepEqual(result.updatedArtifacts, [{ type: 'addition', path: lock, contents:
    'b'.repeat(64) + '  community.docker-5.4.2.tar.gz\n' +
    'b'.repeat(64) + '  community.general-13.5.2.tar.gz\n' +
    'a'.repeat(64) + '  community.library_inventory_filtering-1.1.5.tar.gz\n' }]);
  const args = { packageFileName: packageFile, config, updatedDeps: upgrades };
  assert.equal(await adapter.updateArtifacts({ ...args, newPackageFileContent: manifest }), null);
  assert.equal(requests.length, 2, 'Never regenerate an unchanged pin');
  const unrequested = await adapter.updateArtifacts({ ...args, newPackageFileContent: manifest.replace('5.4.0', '9.9.9') });
  assert.equal(unrequested[0].artifactError.fileName, lock);
  const rebased = collectionManager(original, {
    parse, branchExists: () => true, checksum: () => 'c'.repeat(64),
    getFile: (file, ref) => ref === config.branchName ? result.updatedArtifacts[0].contents : getFile(file, ref),
  });
  const drift = await rebased.updateArtifacts({ ...args, newPackageFileContent: result.updatedPackageFiles[0].contents });
  assert.match(drift[0].artifactError.stderr, /Checksum changed/);
  assert(!drift[0].file);
  console.log('Ansible: grouped Renovate artifacts, age policy, verified archives, unchanged checksums and update scope passed.');
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
