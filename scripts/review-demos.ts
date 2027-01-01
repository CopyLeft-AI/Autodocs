import {test_site} from './harness'
import {filmReviewTools} from './gallery/review'

const ctx=await test_site()
try{await filmReviewTools(ctx)}finally{await ctx.close()}
