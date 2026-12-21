// A model made only of elements of a package that an installed store bundle brings (parsed from its
// .ecore, registered with the flow models): the editor opens it with these elements and checks it
// for the engine, as the server runs it (FlowServer.isEngineModel); without the store package it
// would be a Node-RED model.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@ddsr-flow/bundle-trust';
import { registerModelPackages, withFeatureProperties } from '@ddsr-flow/model/core';
import { FlowDocument } from '../src/document.js';
import { storePackages, useEditorBundles } from '../src/editor-bundles';
import { parseEcore } from '../src/models';
import { bundleModels } from '../src/store/remote-editor';

const NS = 'http://example.org/flow/own-editor/1.0';
const ECORE = `<?xml version="1.0" encoding="UTF-8"?>
<ecore:EPackage xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="owned" nsURI="${NS}" nsPrefix="owned">
  <eClassifiers xsi:type="ecore:EClass" name="OwnTask" eSuperTypes="http://eclipse.org/fennec/flow/1.0#//Task"/>
</ecore:EPackage>`;
const MODEL = `<?xml version="1.0" encoding="UTF-8"?>
<flow:Definitions xmlns:xmi="http://www.omg.org/XMI" xmi:version="2.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:flow="http://eclipse.org/fennec/flow/1.0" xmlns:owned="${NS}" id="own" name="own">
  <rootElements xsi:type="flow:Process" id="p">
    <flowElements xsi:type="owned:OwnTask" id="a" name="a"/>
    <flowElements xsi:type="owned:OwnTask" id="b" name="b"/>
    <flowElements xsi:type="flow:SequenceFlow" id="w" sourceRef="a" targetRef="b"/>
  </rootElements>
</flow:Definitions>`;

describe('a package of an installed store bundle', () => {
  it('its elements open, and the model is an engine model', () => {
    const pkg = withFeatureProperties(parseEcore(ECORE, '/api/bundles/files/own/1.0.0/model/own.ecore'));
    registerModelPackages([pkg]);
    useEditorBundles([{ contribution: { bundle: 'own', packages: [], palette: [], inspector: [] }, epackages: [pkg] }]);
    expect(FlowDocument.parse(MODEL).usesEngine()).toBe(false);
    storePackages.add(NS);
    const doc = FlowDocument.parse(MODEL);
    expect(doc.all().map((o) => (o as { id?: string }).id)).toEqual(expect.arrayContaining(['a', 'b', 'w']));
    expect(doc.usesEngine()).toBe(true);
    storePackages.delete(NS);
    useEditorBundles([]);
  });
});

const NS2 = 'http://example.org/flow/own-remote/1.0';
/** As emfts-codegen and the Ecore editor write it: the supertype as a file reference. */
const ECORE2 = ECORE.replace(NS, NS2).replace(/owned/g, 'remote').replace('http://eclipse.org/fennec/flow/1.0#//Task', 'flow.ecore#//Task');
const MODEL2 = MODEL.replace(NS, NS2).replace(/owned/g, 'remote');

describe('the models of a remote editor part (bundleModels)', () => {
  afterEach(() => { vi.unstubAllGlobals(); useEditorBundles([]); });

  it('checked, parsed with the file reference resolved, registered: a stored model keeps its elements', async () => {
    const url = '/api/bundles/files/remote/1.0.0/model/remote.ecore';
    vi.stubGlobal('fetch', async (u: string) => (u === url ? new Response(ECORE2) : new Response('', { status: 404 })));
    const bytes = new TextEncoder().encode(ECORE2);
    await expect(bundleModels({ id: 'remote', models: [{ url, sha256: await sha256(new TextEncoder().encode('other')) }] })).rejects.toThrow();
    const [pkg] = await bundleModels({ id: 'remote', models: [{ url, sha256: await sha256(bytes) }] });
    expect(pkg.getNsURI()).toBe(NS2);
    const task = pkg.getEClassifier('OwnTask') as unknown as { getEAllSuperTypes(): { toArray(): Array<{ getName(): string }> } };
    expect(task.getEAllSuperTypes().toArray().map((c) => c.getName())).toContain('FlowNode');
    // known to the editor (its bundle loaded): the loader reads the elements, nothing is dropped
    useEditorBundles([{ contribution: { bundle: 'remote', packages: [], palette: [], inspector: [] }, epackages: [pkg] }]);
    const doc = FlowDocument.parse(MODEL2);
    expect(doc.all().map((o) => (o as { id?: string }).id)).toEqual(expect.arrayContaining(['a', 'b', 'w']));
    expect((doc.all().find((o) => (o as { id?: string }).id === 'a') as { name?: string }).name).toBe('a');
    expect(doc.toXmi()).toContain('remote:OwnTask');
  });
});
