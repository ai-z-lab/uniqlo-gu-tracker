import test from 'node:test';
import assert from 'node:assert/strict';
import { imageUrlOfItem, isOfficialImageUrl } from './product-image.mjs';

const item = {
  representative: { color: { displayCode: '69' } },
  images: {
    main: {
      57: { image: 'https://image.uniqlo.com/UQ/ST3/AsianCommon/imagesgoods/479755/item/goods_57_479755_3x4.jpg' },
      69: { image: 'https://image.uniqlo.com/UQ/ST3/jp/imagesgoods/479755/item/jpgoods_69_479755_3x4.jpg' },
    },
  },
};

test('imageUrlOfItem: 代表色の写真を選ぶ', () => {
  assert.equal(imageUrlOfItem(item), 'https://image.uniqlo.com/UQ/ST3/jp/imagesgoods/479755/item/jpgoods_69_479755_3x4.jpg');
});

test('imageUrlOfItem: 代表色の写真が無ければ最初の色', () => {
  const noRep = { ...item, representative: { color: { displayCode: '09' } } };
  assert.equal(imageUrlOfItem(noRep), 'https://image.uniqlo.com/UQ/ST3/AsianCommon/imagesgoods/479755/item/goods_57_479755_3x4.jpg');
});

test('imageUrlOfItem: 写真が無い・公式以外のホストなら null', () => {
  assert.equal(imageUrlOfItem({}), null);
  assert.equal(imageUrlOfItem({ images: { main: { 1: { image: 'https://example.com/a.jpg' } } } }), null);
  assert.equal(imageUrlOfItem({ images: { main: { 1: { image: 'http://image.uniqlo.com/a.jpg' } } } }), null);
});

test('isOfficialImageUrl: GU の画像ホストも通す', () => {
  assert.equal(isOfficialImageUrl('https://image.uniqlo.com/GU/ST3/jp/imagesgoods/361142/item/jpgoods_36_361142_3x4.jpg'), true);
  assert.equal(isOfficialImageUrl('https://www.gu-global.com/a.jpg'), true);
  assert.equal(isOfficialImageUrl('https://evil-uniqlo.com/a.jpg'), false);
});
