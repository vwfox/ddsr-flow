// The editor part of an installed bundle (docs/bundle-store.md §4): the server names it as a URL
// of its own (/api/bundles/files/<id>/<version>/editor.js) with the SHA-256 from the checked
// manifest. The editor loads the bytes, checks them again (@ddsr-flow/bundle-trust; protects also
// against a changed file under /data/bundles), and imports exactly these bytes through a Blob URL:
// no second load from the original URL. Its shared imports are __tsm__.require calls
// (shared-libs.ts). Its own EPackages come with its code (epackages); a model of the manifest that
// the code does not bring is parsed from its .ecore (checked too), registered with the flow models
// and added (bundleModels).
import type { EPackage } from '@emfts/core';
import { checkDigest } from '@ddsr-flow/bundle-trust';
import { registerModelPackages } from '@ddsr-flow/model/core';
import type { EditorModule, ServerBundle } from '../bundle-loader';
import { storePackages } from '../editor-bundles';
import { registerSharedLibraries } from './shared-libs';
import { parseBundleEcore } from './wasm-editor';

const bytesOf = async (url: string): Promise<Uint8Array> => {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
};

/** Loads, checks and imports the editor part of an installed bundle. */
export async function importRemoteEditor(b: ServerBundle, shared?: Record<string, string>): Promise<EditorModule> {
  if (!b.editor || !b.editorSha256) throw new Error(`${b.id}: no checked editor part`);
  await registerSharedLibraries(shared);
  const code = await bytesOf(b.editor);
  await checkDigest(code, b.editorSha256, `${b.id} editor.js`);
  const url = URL.createObjectURL(new Blob([code as BlobPart], { type: 'text/javascript' }));
  let mod: EditorModule;
  try {
    mod = await import(/* @vite-ignore */ url) as EditorModule;
  } finally {
    URL.revokeObjectURL(url);
  }
  if (!mod?.editorBundle) throw new Error(`${b.id}: editor.js exports no editorBundle`);
  const known = new Set((mod.editorBundle.epackages ?? []).map((p) => p.getNsURI()));
  const parsed = await bundleModels(b, known);
  if (parsed.length) mod.editorBundle.epackages = [...(mod.editorBundle.epackages ?? []), ...parsed];
  for (const p of mod.editorBundle.epackages ?? []) if (p.getNsURI()) storePackages.add(p.getNsURI()!);
  return mod;
}

/**
 * The models of the manifest that the code of the editor part does not bring: fetched, checked
 * against the manifest, parsed (references written as a file, flow.ecore#//Task, become the nsURI
 * of the package, as on the server), with a property per feature, and registered with the flow
 * models. Without the registration the loader of a stored model does not know their classes and
 * drops their elements (unknown.ts keeps only elements of packages the editor does not know), and
 * the next save writes the model without them.
 */
export async function bundleModels(b: Pick<ServerBundle, 'id' | 'models'>, known: ReadonlySet<string | null | undefined> = new Set()): Promise<EPackage[]> {
  const out: EPackage[] = [];
  for (const m of b.models ?? []) {
    const bytes = await bytesOf(m.url);
    await checkDigest(bytes, m.sha256, `${b.id} ${m.url.split('/').pop()}`);
    const text = new TextDecoder().decode(bytes);
    // the package of the root (its nsURI attribute): parsed only when the code does not bring it
    const ns = /<ecore:EPackage[^>]*\snsURI="([^"]+)"/.exec(text)?.[1];
    if (ns && known.has(ns)) continue;
    const pkg = parseBundleEcore(text, m.url);
    if (!known.has(pkg.getNsURI())) out.push(pkg);
  }
  registerModelPackages(out);
  return out;
}
