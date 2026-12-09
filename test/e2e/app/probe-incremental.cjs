const { probe } = require('./probe.cjs');
const exported = require('../../../dist/incremental.cjs');
const Base = exported.default ?? exported;

class ProbedHandler extends Base {}
for (const name of ['get', 'set', 'revalidateTag']) {
  ProbedHandler.prototype[name] = probe(`cacheHandler.${name}`, Base.prototype[name]);
}
module.exports = ProbedHandler;
