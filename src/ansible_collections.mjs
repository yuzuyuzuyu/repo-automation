// Opt-in artifact support for the pinned Renovate engine. Never run caller code.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';

const requirements = 'requirements.yml';
const lock = 'requirements.collections.sha256';
const repository = name => name === 'community.library_inventory_filtering_v1'
  ? 'community.library_inventory_filtering' : name;
const filename = (name, version) => repository(name) + '-' + version + '.tar.gz';

function pins(content, parse) {
  const result = new Map();
  for (const { name, version } of parse(content).collections) {
    if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(name) || !/^==\d+\.\d+\.\d+$/.test(version) || result.has(name)) {
      throw new Error('Expected unique, exactly pinned Ansible collections');
    }
    result.set(name, version.slice(2));
  }
  return result;
}

// Check every file, executable bit and symlink against the upstream Git tree.
// Read in memory, without unpacking anything into the privileged runner.
export function verifySource(bytes, tree, name, version, { entriesSync, parse }) {
  if (tree.truncated !== false) throw new Error('Incomplete upstream Git tree');
  const files = new Map(tree.tree.filter(f => f.type !== 'tree').map(f => [f.path, f]));
  const prefix = repository(name) + '-' + version + '/';
  let metadata;
  for (const entry of entriesSync(gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }), { strict: true })) {
    if (!entry.path.startsWith(prefix) || entry.path.split('/').includes('..')) {
      throw new Error('Unexpected archive path');
    }
    if (entry.type === 'Directory') continue;
    const path = entry.path.slice(prefix.length);
    const expected = files.get(path);
    const link = entry.type === 'SymbolicLink';
    const mode = link ? '120000' : (entry.mode & 0o111) ? '100755' : '100644';
    if ((!link && entry.type !== 'File') || expected?.type !== 'blob' || expected.mode !== mode) {
      throw new Error('Unexpected archive entry: ' + path);
    }
    const data = link ? Buffer.from(entry.linkpath) : Buffer.from(entry.bytes());
    // GitHub's tree API identifies Git blobs by their Git object IDs.
    const oid = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
    if (oid !== expected.sha) throw new Error('Upstream file mismatch: ' + path);
    if (path === 'galaxy.yml' && !link) metadata = data;
    files.delete(path);
  }
  if (!metadata || files.size) throw new Error('Incomplete collection archive');
  const info = parse(metadata.toString('utf8'));
  if (info.namespace + '.' + info.name !== name || info.version !== version) {
    throw new Error('Unexpected collection identity for ' + name);
  }
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

export function collectionManager(manager, { parse, getFile, branchExists, checksum }) {
  if (manager.updateArtifacts) throw new Error('Review native Ansible artifact support before upgrading the adapter');
  return {
    ...manager,
    supportedDatasources: [...manager.supportedDatasources, 'github-releases'],
    extractPackageFile(content, file, config) {
      const result = manager.extractPackageFile(content, file, config);
      if (file !== requirements || !result) return result;
      for (const dep of result.deps) {
        if (dep.datasource !== 'galaxy-collection') continue;
        // Discover the same upstream releases used by the installer even during Galaxy outages.
        dep.packageName = 'ansible-collections/' + repository(dep.depName);
        dep.datasource = 'github-releases';
        dep.versioning = 'pep440';
      }
      return result;
    },
    async updateArtifacts({ packageFileName, newPackageFileContent, updatedDeps, config }) {
      if (packageFileName !== requirements || !updatedDeps?.length) return null;
      try {
        const before = pins(await getFile(requirements, config.baseBranch), parse);
        const after = pins(newPackageFileContent, parse);
        const previous = await getFile(lock, config.baseBranch);
        const lines = previous.trimEnd().split('\n');
        if (!before.size || before.size !== after.size || lines.length !== before.size) {
          throw new Error('Collection set changed or lock is incomplete');
        }
        // On a rebase the branch may already pin the proposed release. Never
        // bless new bytes for that same release, even if upstream moved a tag.
        const existing = branchExists(config.branchName)
          ? (await getFile(lock, config.branchName))?.split('\n') ?? []
          : [];
        let changed = false;
        for (const [name, old] of before) {
          const version = after.get(name);
          const index = lines.findIndex(line => /^[0-9a-f]{64}  /.test(line) && line.slice(66) === filename(name, old));
          if (index < 0 || !version) throw new Error('Missing base pin or checksum for ' + name);
          if (old === version) continue;
          if (!updatedDeps.some(d => d.depName === name && d.newValue === '==' + version)) {
            throw new Error('Unrequested collection change: ' + name);
          }
          const digest = await checksum(name, version);
          const target = filename(name, version);
          const prior = existing.find(line => line.endsWith('  ' + target));
          if (prior && prior.slice(0, 64) !== digest) {
            throw new Error('Checksum changed for ' + target + '. Investigate the upstream release.');
          }
          lines[index] = digest + '  ' + target;
          changed = true;
        }
        if (!changed) return null;
        return [{ file: { type: 'addition', path: lock, contents: lines.join('\n') + '\n' } }];
      } catch (error) {
        return [{ artifactError: { fileName: lock, stderr: error.message } }];
      }
    },
  };
}

export async function enableCollectionChecksums(load, entrypoint) {
  // Use the pinned engine's dependencies, never a consumer's node_modules.
  const require = createRequire(entrypoint);
  const { parse } = require('yaml');
  const { entriesSync } = require('tar');
  const { getManagers } = await load('modules/manager/index.js');
  const { getFile, branchExists } = await load('util/git/index.js');
  const { GithubHttp } = await load('util/http/github.js');
  const managers = getManagers();
  const http = new GithubHttp('github-releases');
  managers.set('ansible-galaxy', collectionManager(managers.get('ansible-galaxy'), {
    parse, getFile, branchExists,
    async checksum(name, version) {
      const repo = 'ansible-collections/' + repository(name);
      const { body } = await http.getJsonUnchecked('https://api.github.com/repos/' + repo + '/git/trees/' + version + '?recursive=1');
      const response = await fetch('https://codeload.github.com/' + repo + '/tar.gz/refs/tags/' + version, {
        redirect: 'error', signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error('Collection download failed for ' + name + ': ' + response.status);
      const digest = verifySource(await response.arrayBuffer(), body, name, version, { entriesSync, parse });
      console.log('Verified upstream Ansible collection ' + name + ' ' + version);
      return digest;
    },
  }));
}
