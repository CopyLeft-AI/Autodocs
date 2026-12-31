import {test_site} from './harness'
import {film_main} from './gallery/main'

const ctx=await test_site()
try{await film_main(ctx)}finally{await ctx.close()}
