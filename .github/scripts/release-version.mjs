import { appendFileSync, readFileSync } from 'node:fs';

const withTag = process.argv[2] === '--tag';
const tag = process.argv[3];

if ((withTag && (process.argv.length !== 4 || !tag)) || (!withTag && process.argv.length !== 2)) {
  throw new Error('Usage: node .github/scripts/release-version.mjs [--tag <tag>]');
}

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const cargo = readFileSync('src-tauri/Cargo.toml', 'utf8');
const cargoPackage = cargo.split(/^\[/m).find((section) => section.startsWith('package]')) ?? '';
const cargoName = /^name\s*=\s*"([^"]+)"/m.exec(cargoPackage)?.[1];
const cargoLock = readFileSync('src-tauri/Cargo.lock', 'utf8').split(/^\[\[package\]\]/m);
const localCargoLock = cargoLock.find((section) => !/^source\s*=/m.test(section) && /^name\s*=\s*"([^"]+)"/m.exec(section)?.[1] === cargoName);
const lock = json('package-lock.json');
const version = json('package.json').version;
const versions = {
  'package-lock.json': lock.version,
  'package-lock.json (root)': lock.packages?.['']?.version,
  'src-tauri/Cargo.toml': /^version\s*=\s*"([^"]+)"/m.exec(cargoPackage)?.[1],
  'src-tauri/Cargo.lock': /^version\s*=\s*"([^"]+)"/m.exec(localCargoLock ?? '')?.[1],
  'src-tauri/tauri.conf.json': json('src-tauri/tauri.conf.json').version,
};

// Build labels omit metadata so one immutable tag maps to one package version.
const match = /^(0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
if (!match || match[2]?.split('.').some((identifier) => /^0\d+$/.test(identifier))) {
  throw new Error(`Unsupported package version: ${version}`);
}

for (const [path, other] of Object.entries(versions)) {
  if (other !== version) throw new Error(`${path} has version ${other}; expected ${version}`);
}
if (withTag && tag !== `v${version}`) throw new Error(`Tag ${tag} must match v${version}`);

const preview = !withTag || match[1] === '0' || Boolean(match[2]);
console.log(`Validated HopSlate ${version} (${preview ? 'preview' : 'stable draft'})`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\npreview=${preview}\n`);
}
