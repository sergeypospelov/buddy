const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');

const componentPath = path.join(__dirname, 'PartnerAvatar.tsx');
const componentSource = fs.readFileSync(componentPath, 'utf8');
const componentJs = ts.transpileModule(componentSource, {
  compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const componentModule = new Module(componentPath, module);
componentModule.filename = componentPath;
componentModule.paths = Module._nodeModulePaths(path.dirname(componentPath));
componentModule._compile(componentJs, componentPath);
const PartnerAvatar = componentModule.exports.default;

function renderMouth(mouthOpening) {
  return renderToStaticMarkup(React.createElement(PartnerAvatar, {
    partner: { id: 'teacher', name: 'Emma', avatar: '/partners/teacher.svg' },
    mouthOpening,
  }));
}

test('maps neutral, partial, and full mouth levels to avatar states', () => {
  assert.match(renderMouth(0), /data-mouth-state="closed"/);
  assert.match(renderMouth(0.35), /data-mouth-state="partial"/);
  assert.match(renderMouth(0.8), /data-mouth-state="open"/);
});

test('keeps unavailable or invalid signal in a closed neutral state', () => {
  assert.match(renderMouth(undefined), /data-mouth-state="closed"/);
  assert.match(renderMouth(Number.NaN), /data-mouth-state="closed"/);
  assert.match(renderMouth(-1), /data-mouth-state="closed"/);
});
