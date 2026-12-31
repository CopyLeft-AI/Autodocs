import {expect,it} from 'bun:test'
import {database_url} from '../storage/config'

it('should use SQLite when explicitly selected or no database is known',()=>{
    expect(database_url({AUTODOCS_BACKEND:'sqlite',DATABASE_URL:'postgres://host/db'})).toBeUndefined()
    expect(database_url({},'/dev/null')).toBeUndefined()
})
it('should reject incomplete settings instead of silently opening a different workspace',()=>{
    for(const env of [{AUTODOCS_BACKEND:'postgres'},{DATABASE_URL:'broken'},{PGDATABASE:'db'},{PGDATABASE:'db',PGUSER:'u',PGPORT:'bad'}]){
        expect(()=>database_url(env,'/dev/null')).toThrow()
    }
})
it('should respect dedicated URL overrides and encode credentials',()=>{
    const url='postgres://server/db'
    expect(database_url({AUTODOCS_DATABASE_URL:url,DATABASE_URL:'broken'})).toBe(url)
    expect(database_url({POSTGRES_DB:'docs',POSTGRES_USER:'author',POSTGRES_PASSWORD:'a@b'})).toBe('postgresql://author:a%40b@127.0.0.1:5432/docs')
})
