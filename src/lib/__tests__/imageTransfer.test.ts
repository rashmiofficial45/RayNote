import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getNote, updateNote } from '../db';
import { imageTransfer, rememberImages } from '../imageTransfer';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const a = 'data:image/png;base64,' + 'a'.repeat(100000);
const b = 'data:image/png;base64,' + 'b'.repeat(110000);
function documentWith(...urls: string[]) {
  return JSON.stringify({ type: 'doc', content: [
    { type: 'paragraph', content: [{type: 'text', text: 'Test 👋\u0000'}] },
    ...urls.map(src => ({type:'image',attrs:{src}})),
  ]});
}

it('sends only a small manifest for unchanged, repeated and reordered images', () => {
  rememberImages('a', 'v1', documentWith('data:image/png;base64,tiny',a,b));
  const doc = documentWith(b,a,b);
  const packed = imageTransfer('a','v1',doc)!.payload;
  expect(packed.media).toEqual({ images: [2,1], order: [0,1,0] });
  expect(JSON.stringify(packed).length).toBeLessThan(512);
  const parts = packed.content.split('\0');
  expect(parts[0]+b+parts[1]+a+parts[2]+b+parts[3]).toBe(doc);
  for (const [id,rev] of [['b','v1'],['a','v2']]) {
    expect(imageTransfer(id,rev,doc)!.payload.media.images).toEqual([b,a]);
  }
});

it('retries a missing media base once with the complete original and revision guard', async () => {
  vi.mocked(invoke).mockReset().mockResolvedValueOnce({ updated_at:'v1', content:documentWith(a) })
    .mockRejectedValueOnce('MEDIA_BASE_UNAVAILABLE').mockResolvedValueOnce('v2');
  await getNote('photo');
  await updateNote('photo','Title',documentWith(a,a,a),'v1');
  expect(vi.mocked(invoke).mock.calls[1][1]).toMatchObject({ media: {images:[0],order:[0,0,0]} });
  expect(vi.mocked(invoke).mock.calls[2][1]).toEqual({
    id:'photo',title:'Title',content:documentWith(a,a,a),journal:true,expectedUpdatedAt:'v1',
  });
});
