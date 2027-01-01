// TEST ONLY. Opt-in preload for one diagnostic CLI process. The compiled
// entry point still runs normally. Only the in-memory main block is timed.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';

const target=pathToFileURL(process.argv[1]).href;
const call='const result = run(process.argv.slice(2));';
const write=String.raw`process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result) + '\n');`;

registerHooks({
  load(url,context,next){
    const loaded=next(url,context);
    if(url!==target)return loaded;
    let source=String(loaded.source);
    for(const point of [call,write])
      assert.equal(source.split(point).length,2,'Unexpected CLI timing anchor: '+point);
    source=source.replace(call,`const relayStart=process.hrtime.bigint();
      ${call}
      const relayResult=process.hrtime.bigint();`);
    // The stdout callback includes serialization and the child-side flush.
    // Marker delivery and any residual pipe drain are part of close_ms.
    source=source.replace(write,`${write.slice(0,-2)},()=>{
      const relayOutput=process.hrtime.bigint();
      process.stderr.write('RELAY_TEST_ONLY_NS '+[relayStart,relayResult,relayOutput].join(' ')+'\\n');
    });`);
    return {...loaded,source};
  }
});
