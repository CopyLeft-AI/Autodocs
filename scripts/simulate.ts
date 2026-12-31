// Ours
import {simulator} from '../src/test/provider'
const provider=await simulator(Number(process.env.PORT??48600))
console.log(JSON.stringify({type:'result',service:'Synthetic answers',url:provider.url}))
process.once('SIGINT',provider.stop)
process.once('SIGTERM',provider.stop)
