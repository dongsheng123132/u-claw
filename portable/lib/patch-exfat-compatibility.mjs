// Windows exFAT: retain full file identity checks and publish by no-replace rename.
// Pinned to reviewed upstream bytes; unknown/partial vendor patches fail closed.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const hashes={
 'pinned-write.js':'cfb6b0f12b77cc028f8a33a6ffba92fb804eb1d769f280c9edbae4f9c927af9d',
 'root-write-verification.js':'1cb9c3074e857ca7b3e660cbbd4d483b308f0a6fbe82dde0e8fd6ace99c124da',
 'hardlink-fallback.js':'f222911abd9e53100987589ed86b34b1a76993c251a56529c94606a62870d23d',
 'openclaw-cli-shim-LRKaYTVB.mjs':'179ff9c3cbf15177bbd436846d991ef356824cf5773e1ace51fa6601d44672e8',
 'diagnostic-stability-bundle-DcoVIIR7.mjs':'6aad9944caca8a64569d52ee835a1a21b85dd8caf99067ddb384183783a7ff4a',
};
const sha=s=>createHash('sha256').update(s).digest('hex');
export function patchExfatCompatibility(core) {
 const packageDir=path.join(core,'node_modules/@openclaw/fs-safe');
 if(JSON.parse(fs.readFileSync(path.join(packageDir,'package.json'))).version!=='0.26.0')throw Error('Unreviewed fs-safe version');
 if(JSON.parse(fs.readFileSync(path.join(core,'node_modules/openclaw/package.json'))).version!=='2026.10.9')throw Error('Unreviewed OpenClaw version');
 const base=path.join(packageDir,'dist');
 const changes=new Map();
 function patch(file,from,to){if(!changes.has(file))changes.set(file,[]);changes.get(file).push([from,to]);}
const gate='process.platform === "win32" && process.env.FS_SAFE_NATIVE_MODE === "off" && process.env.OPENCLAW_PORTABLE_RENAME_IDENTITY === "verify-content-with-lock"';
// These startup writers use the atomic API directly, bypassing pinned-write's
// default policy. Keep NTFS's original async writer; opt in only on exFAT.
patch('openclaw-cli-shim-LRKaYTVB.mjs','import fs from "node:fs/promises";','import fs from "node:fs/promises";\nimport { replaceFileAtomic } from "@openclaw/fs-safe/atomic";');
const shimOriginal='\tawait writeTextAtomic(executablePath, content, {\n\t\tmode: 448,\n\t\tdirMode: 448,\n\t\tdurable: false,\n\t\ttempPrefix: "openclaw-agent-cli"\n\t});';
patch('openclaw-cli-shim-LRKaYTVB.mjs',shimOriginal,`\tif (${gate}) {
\t\tawait replaceFileAtomic({
\t\t\tfilePath: executablePath, content, mode: 448, dirMode: 448,
\t\t\tcopyFallbackOnPermissionError: true, syncTempFile: false, syncParentDir: false,
\t\t\ttempPrefix: "openclaw-agent-cli", renameIdentity: "verify-content-with-lock"
\t\t});
\t} else {
${shimOriginal.replaceAll('\n','\n\t').replace(/^\t/,'\t\t')}
\t}`);
patch('diagnostic-stability-bundle-DcoVIIR7.mjs','\t\t\ttempPrefix: ".openclaw-stability"',`\t\t\ttempPrefix: ".openclaw-stability",\n\t\t\trenameIdentity: ${gate} ? "verify-content-with-lock" : "strict"`);
patch('pinned-write.js','if (renameIdentity !== "verify-content-with-lock") {',`if (renameIdentity !== "verify-content-with-lock" && !(renameIdentity === undefined && ${gate})) {`);
patch('root-write-verification.js','    let needsPathOpen = false;',`    // Rebase onto the same retained handle after exFAT rename. Never accept a different file on the volume.
    if (${gate}) {
        const current = fsSync.fstatSync(params.fd, { bigint: true });
        if (current.dev !== params.expectedIdentity.dev) throw new FsSafeError("path-mismatch", "write moved across volumes");
        params = { ...params, expectedIdentity: {dev: current.dev, ino: current.ino} };
    }
    let needsPathOpen = false;`);
// fs-safe 0.26 publishes copy stages through a placeholder when hardlinks are
// unavailable. exFAT reports EISDIR for that attempt; the remaining codes are
// already upstream. Routing EISDIR into the placeholder path keeps publishing
// no-replace without a PowerShell helper.
patch('hardlink-fallback.js','const HARDLINK_FALLBACK_CODES = new Set(["EACCES", "EPERM", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);','const HARDLINK_FALLBACK_CODES = new Set(["EACCES", "EPERM", "EISDIR", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);');
  const prepared=[];
  for(const [file,replacements] of changes){
   const target=path.join(file.endsWith('.mjs') ? path.join(core,'node_modules/openclaw/dist') : base,file),source=fs.readFileSync(target,'utf8');
   let restored=source;
   for(const [from,to] of [...replacements].reverse())restored=restored.replace(to,()=>from);
   if(replacements.every(([,to])=>source.split(to).length===2)&&sha(restored)===hashes[file])continue;
   if(sha(source)!==hashes[file])throw Error('Unreviewed vendor bytes: '+file);
   let output=source;
   for(const [from,to] of replacements){if(output.split(from).length!==2)throw Error('Unexpected anchor: '+file);output=output.replace(from,()=>to);}
   prepared.push([target,output]);
  }
  for(const [target,output] of prepared){fs.writeFileSync(target+'.uclaw-stage',output);fs.renameSync(target+'.uclaw-stage',target);}
  return {version:'2026.10.9',files:prepared.map(([p])=>path.basename(p))};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(patchExfatCompatibility(path.resolve(process.argv[2]))));
