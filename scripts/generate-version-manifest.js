#!/usr/bin/env node
/**
 * 根据构建产物目录生成 SHA256SUMS.txt 与发布到 gh-pages 的 version.json / index.html。
 * 用法：
 *   node scripts/generate-version-manifest.js --tag v1.0.4 --artifacts-dir release-assets --output-dir pages-dist
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function extractChangelogForVersion(changelogText, version) {
  const cleanVer = String(version || '').replace(/^v/i, '');
  if (!changelogText || !cleanVer) return '';
  const escaped = cleanVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRe = new RegExp(`^##\\s+\\[?v?${escaped}\\]?.*$`, 'm');
  const match = headingRe.exec(changelogText);
  if (!match) return '';
  const rest = changelogText.slice(match.index + match[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  const section = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
  return section.slice(0, 2000);
}

export function generateVersionManifest(options) {
  const tag = String(options.tag || '').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error('无效的发布 tag，必须为 vX.Y.Z 格式：' + tag);
  }
  const version = tag.slice(1);
  const repo = String(options.repo || 'cfdywds/chrome-bookmark-manager').trim();
  const artifactsDir = path.resolve(options.artifactsDir);
  const outputDir = path.resolve(options.outputDir);
  fs.mkdirSync(outputDir, { recursive: true });

  const entries = fs
    .readdirSync(artifactsDir)
    .filter(name => {
      if (name === 'SHA256SUMS.txt' || name === 'version.json') return false;
      return fs.statSync(path.join(artifactsDir, name)).isFile();
    })
    .sort();

  const artifacts = {};
  const checksumLines = [];

  for (const name of entries) {
    const filePath = path.join(artifactsDir, name);
    const size = fs.statSync(filePath).size;
    const sha256 = sha256File(filePath);
    const downloadUrl = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    artifacts[name] = {
      name,
      sha256,
      size,
      sizeText: formatSize(size),
      downloadUrl
    };
    checksumLines.push(`${sha256}  ${name}`);
  }

  const findByPattern = pattern => Object.values(artifacts).find(item => pattern.test(item.name)) || null;

  const extension = findByPattern(/^bookmark-manager-\d+\.\d+\.\d+\.zip$/i);
  if (!extension) {
    throw new Error('产物目录中未找到扩展压缩包 bookmark-manager-X.Y.Z.zip');
  }

  const changelogPath = options.changelogPath ? path.resolve(options.changelogPath) : '';
  const changelogRaw =
    changelogPath && fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '';
  const changelog =
    extractChangelogForVersion(changelogRaw, version) || `书签管家 ${tag} 常规更新与稳定性优化`;

  const versionJson = {
    version,
    versionTag: tag,
    title: `书签管家 ${tag}`,
    changelog,
    publishedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    htmlUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    extensionDownloadUrl: extension.downloadUrl,
    extensionSha256: extension.sha256,
    artifacts: {
      extension,
      ...artifacts
    },
    helpers: {
      windowsInstaller: findByPattern(/^BookmarkManager-Updater-Setup-.*-windows-x64\.exe$/i),
      windowsBinary: findByPattern(/^bookmark-manager-updater-.*-windows-amd64\.exe$/i),
      macosArm64: findByPattern(/^bookmark-manager-updater-.*-darwin-arm64\.tar\.gz$/i),
      macosAmd64: findByPattern(/^bookmark-manager-updater-.*-darwin-amd64\.tar\.gz$/i),
      linuxAmd64: findByPattern(/^bookmark-manager-updater-.*-linux-amd64\.tar\.gz$/i)
    }
  };

  const shaPath = path.join(artifactsDir, 'SHA256SUMS.txt');
  const shaText = checksumLines.join('\n') + '\n';
  fs.writeFileSync(shaPath, shaText, 'utf8');
  fs.writeFileSync(path.join(outputDir, 'SHA256SUMS.txt'), shaText, 'utf8');
  fs.writeFileSync(
    path.join(outputDir, 'version.json'),
    JSON.stringify(versionJson, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(outputDir, 'index.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>书签管家 · 在线更新元数据</title></head><body><h1>书签管家最新版本：${tag}</h1><p><a href="./version.json">version.json</a> · <a href="./SHA256SUMS.txt">SHA256SUMS.txt</a> · <a href="${versionJson.htmlUrl}">GitHub Release</a></p></body></html>\n`,
    'utf8'
  );

  return versionJson;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('generate-version-manifest.js')) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag || !args['artifacts-dir'] || !args['output-dir']) {
    console.error(
      '用法：node scripts/generate-version-manifest.js --tag v1.0.4 --artifacts-dir <dir> --output-dir <dir> [--repo owner/name] [--changelog CHANGELOG.md]'
    );
    process.exit(1);
  }
  const result = generateVersionManifest({
    tag: args.tag,
    repo: args.repo,
    artifactsDir: args['artifacts-dir'],
    outputDir: args['output-dir'],
    changelogPath: args.changelog || 'CHANGELOG.md'
  });
  console.log(`已生成 version.json（${result.versionTag}，SHA-256: ${result.extensionSha256}）`);
}
