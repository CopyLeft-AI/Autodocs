import {database_url} from './storage/config'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import type {Person,Access,Session,Summary,Guide} from '../shared-types/records'
import {requireThat} from './domain/errors'
import {visible_session} from './domain/visibility'
import {catalog_session,install_catalog} from './knowledge/catalog'

export const home=path.resolve(process.env.AUTODOCS_HOME||'.autodocs')
process.umask(0o077)
mkdirSync(home,{recursive:true,mode:0o700})
export const postgres_url=database_url()
export const db=new Database(postgres_url?':memory:':path.join(home,'workspace.sqlite'),{create:true,strict:true})
db.exec(`
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS accounts(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE COLLATE NOCASE,
 hash TEXT, admin INTEGER NOT NULL, configure INTEGER DEFAULT 0, oidc TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, person TEXT REFERENCES accounts(id) ON DELETE CASCADE, expires INTEGER);
CREATE TABLE IF NOT EXISTS teams(name TEXT PRIMARY KEY, admin INTEGER, configure INTEGER, remote TEXT);
CREATE TABLE IF NOT EXISTS members(team TEXT REFERENCES teams(name) ON DELETE CASCADE, person TEXT REFERENCES accounts(id) ON DELETE CASCADE, PRIMARY KEY(team,person));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, owner TEXT REFERENCES accounts(id), sha TEXT, revision INTEGER, summary TEXT, data TEXT, original BLOB);
CREATE INDEX IF NOT EXISTS copies ON sessions(owner,sha);
CREATE TABLE IF NOT EXISTS shares(session TEXT REFERENCES sessions(id) ON DELETE CASCADE, person TEXT REFERENCES accounts(id) ON DELETE CASCADE, role TEXT, until INTEGER,PRIMARY KEY(session,person));
CREATE TABLE IF NOT EXISTS group_shares(session TEXT REFERENCES sessions(id) ON DELETE CASCADE, team TEXT REFERENCES teams(name) ON DELETE CASCADE, role TEXT, until INTEGER,PRIMARY KEY(session,team));
CREATE VIEW IF NOT EXISTS effective_shares AS
 SELECT session,person,CASE MAX(role='editor') WHEN 1 THEN 'editor' ELSE 'viewer' END role FROM (
    SELECT session,person,role,until FROM shares UNION ALL
    SELECT g.session,m.person,g.role,g.until FROM group_shares g JOIN members m ON g.team=m.team
 ) WHERE until=0 OR until>unixepoch('subsec')*1000 GROUP BY session,person;
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, person TEXT REFERENCES accounts(id), session TEXT REFERENCES sessions(id) ON DELETE CASCADE, data TEXT);
CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, hash TEXT UNIQUE, until INTEGER, seq INTEGER, bytes INTEGER, done INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS packets(id INTEGER PRIMARY KEY, room TEXT REFERENCES rooms(id) ON DELETE CASCADE, data TEXT, duration REAL, seq INTEGER, fingerprint TEXT, UNIQUE(room,seq));
CREATE TABLE IF NOT EXISTS room_control(room TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE, cursor INTEGER NOT NULL DEFAULT 0, output_returned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS guides(id TEXT PRIMARY KEY, owner TEXT REFERENCES accounts(id), data TEXT);
CREATE TABLE IF NOT EXISTS resources(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, mime TEXT, data BLOB, caption TEXT);
CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, owner TEXT REFERENCES accounts(id), path TEXT, body TEXT, created TEXT);
`)
const clip_fields=db.query<{name:string},[]>('PRAGMA table_info(resources)').all().map(r=>r.name)
if(!clip_fields.includes('speaker'))db.exec("ALTER TABLE resources ADD COLUMN speaker TEXT DEFAULT ''")
if(!clip_fields.includes('role'))db.exec("ALTER TABLE resources ADD COLUMN role TEXT DEFAULT 'interview'")
if(!clip_fields.includes('sourceId'))db.exec("ALTER TABLE resources ADD COLUMN sourceId TEXT")
if(!db.query("SELECT 1 FROM pragma_table_info('accounts') WHERE name='rights_mode'").get())db.exec("ALTER TABLE accounts ADD COLUMN rights_mode TEXT NOT NULL DEFAULT 'union'")
install_catalog(db)
export const digest=(data:string)=>createHash('sha256').update(data).digest('hex')
export const secret=()=>randomBytes(32).toString('base64url')
export const get=<T>(q:string,...args:(string|number)[])=>db.query<T,(string|number)[]>(q).get(...args)
export const all=<T>(q:string,...args:(string|number)[])=>db.query<T,(string|number)[]>(q).all(...args)
export function person(id:string):Person{
    const row=get<Person>(`SELECT id,email,name,
       (rights_mode!='groups' AND admin) OR (rights_mode!='own' AND EXISTS(SELECT 1 FROM members m JOIN teams t ON m.team=t.name WHERE m.person=a.id AND t.admin=1)) AS canAdmin,
       (rights_mode!='groups' AND configure) OR (rights_mode!='own' AND EXISTS(SELECT 1 FROM members m JOIN teams t ON m.team=t.name WHERE m.person=a.id AND t.configure=1)) AS canConfigure
       FROM accounts a WHERE id=?`,id) as (Person&{canAdmin:number;canConfigure:number})|null
    requireThat(row,'Sign in to continue',401)
    return {id:row.id,name:row.name,email:row.email,admin:!!row.canAdmin,configure:!!(row.canAdmin||row.canConfigure)}
}
export function rights(id:string,person:string):Access|undefined{
    return get<{role:Access}>(`SELECT CASE WHEN s.owner=? THEN 'owner' ELSE a.role END role FROM sessions s LEFT JOIN effective_shares a ON a.session=s.id AND a.person=? WHERE s.id=?`,person,person,id)?.role??undefined
}
export function readSession(id:string,user:string,access:Access='viewer'):Session{
    const s=visible_session(load_session(id,user,access))
    if(s.related.length||s.offsets){
        s.related=s.related.filter(source=>rights(source,user))
        s.offsets=Object.fromEntries(s.related.map(source=>[source,s.offsets?.[source]??0]))
    }
    return s
}
/** Only for domain mutations. Never serialize this object as an API response. */
export function for_update(id:string,user:string,access:'editor'|'owner'='editor'):Session{
    return load_session(id,user,access)
}
/** Validate access before reading any session payload. */
function load_session(id:string,user:string,access:Access):Session{
    const role=rights(id,user)
    requireThat(role,'Recording unavailable',404)
    requireThat(role==='owner'||role===access||access==='viewer','Insufficient access',403)
    const s:Session=JSON.parse(get<{data:string}>('SELECT data FROM sessions WHERE id=?',id)!.data)
    s.access=role
    return s
}
export function summary(s:Session):Summary{
    const {id,title,owner,createdAt,duration,access,source,consent,license,project,live,revision,kept,masked}=s
    const visible=visible_session(s)
    return {id,title,owner,createdAt,duration,access,source,consent,license,project,live,revision,kept,masked,
        count:s.notes.length,pending:s.notes.filter(n=>n.status==='pending'||n.status==='deferred').length,steps:s.steps.length,
        unanswered:visible.questions.filter(q=>!q.answer).length,labels:s.tags,system:s.environment.slice(0,200),
        goal:s.mission.slice(0,300),privateCount:s.notes.filter(n=>['secret','password','passwordAgain'].includes(n.kind)&&n.status!=='rejected').length}
}
export function listSessions(person:string):Summary[]{
    return all<{summary:string;role:Access;byName:string}>(`SELECT s.summary,u.name byName,CASE WHEN s.owner=? THEN 'owner' ELSE a.role END role
       FROM sessions s JOIN accounts u ON u.id=s.owner LEFT JOIN effective_shares a ON s.id=a.session AND a.person=?
       WHERE s.owner=? OR a.role IS NOT NULL ORDER BY s.rowid DESC`,person,person,person).map(r=>({...JSON.parse(r.summary),byName:r.byName,access:r.role}))
}
export function insert(s:Session,sha:string,original:string|null):void{
    db.transaction(()=>{
        db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)',[s.id,s.owner,sha,s.revision,JSON.stringify(summary(s)),JSON.stringify(s),original])
        catalog_session(db,s)
    })()
}
/** Optimistic revision check is in the update, not only in the controller. */
export function save(s:Session):void{
    s.count=s.notes.length
    s.pending=s.notes.filter(n=>n.status==='pending'||n.status==='deferred').length
    const prev=s.revision++
    db.transaction(()=>{
        db.run('UPDATE sessions SET data=?,revision=?,summary=? WHERE id=? AND revision=?',[JSON.stringify(s),s.revision,JSON.stringify(summary(s)),s.id,prev])
        requireThat(get<{updated:number}>('SELECT changes() updated')?.updated===1,'The recording changed. Compare versions before saving.',409)
        catalog_session(db,s)
    })()
}
export function guides(owner:string):Guide[]{
    return all<{data:string}>('SELECT data FROM guides WHERE owner=? ORDER BY rowid DESC',owner).map(row=>JSON.parse(row.data))
}
