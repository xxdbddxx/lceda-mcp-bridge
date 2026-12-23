import {ensureBroker} from '../src/client.mjs';
console.log(JSON.stringify(await ensureBroker(),null,2));
