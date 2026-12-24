import test from 'node:test';
import assert from 'node:assert/strict';
import { bounds, checked, statistics } from './app/review.ts';
import { markdown } from './app/conversation.ts';

test('export preserves authors and order', () => {
  assert.equal(markdown([{role:'user',text:'Hi'},{role:'buddy',author:'Sam',text:'Hey'}]), '**Вы:** Hi\n\n**Sam:** Hey');
});

test('second occurrence and fallback on mismatched transcript', () => {
  const turn = {text:'yes yes', words:[{word:'yes',start:0,end:.3},{word:'yes',start:.6,end:.9}]};
  const issue = {index:1, word:'yes'};
  assert.deepEqual(bounds(turn,issue), [.6,.9]);
  assert.equal(bounds({...turn,text:'no yes'},issue),undefined);
});

test('reject fabricated quote and omit unsupported scores', () => {
  const good = {turn:0,quote:'Hello',why:'Greeting'};
  const review = {good, errors:[], scores:{}};
  assert.throws(() => checked(review,['Bye']));
  assert.equal(checked(review,['Hello']).scores.grammar,null);
});

test('aggregate by user word count across reviewed conversations only', () => {
  const chat = n => ({messages:[{role:'user',text:'one '.repeat(n)},{role:'buddy',text:'two'}],
    review:{errors:Array(5).fill({category:'grammar',turn:0})}});
  assert.equal(statistics([chat(500)])[0].frequency,1);
  assert.equal(statistics([chat(50)])[0].frequency,10);
  const result = statistics([chat(50),chat(450),{messages:[]}])[0];
  assert.equal(result.frequency,2);
  assert.equal(result.examples.length,10);
});
