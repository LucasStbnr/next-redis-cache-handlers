const { probe } = require('./probe.cjs');
const exported = require('../../../dist/use-cache.cjs');
const base = exported.default ?? exported;

module.exports = Object.fromEntries(Object.entries(base).map(([name, method]) => [name, probe(`cacheHandlers.${name}`, method)]));
