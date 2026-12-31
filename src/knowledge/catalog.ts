// External
import type {Database} from 'bun:sqlite'
// Ours
import type {Session,Hit} from '../../shared-types/records'
import {sections,type DocumentVersion} from '../../shared-types/search'
import {sessionHits} from '../domain/knowledge'
import {visible_session} from '../domain/visibility'

/** Content and its search index commit together. Owners can remove every copy. */
export function install_catalog(db:Database):void {
    db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
            title, excerpt, attributes, source_id UNINDEXED, kind UNINDEXED, meta UNINDEXED,
            tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE IF NOT EXISTS catalog(source_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS changes(
            id TEXT PRIMARY KEY, owner TEXT REFERENCES accounts(id) ON DELETE CASCADE,
            path TEXT, created TEXT, action TEXT, revision INTEGER, previous TEXT
        );
        CREATE INDEX IF NOT EXISTS by_path ON documents(owner,path);
        CREATE TRIGGER IF NOT EXISTS discard_record AFTER DELETE ON sessions BEGIN
            DELETE FROM passages WHERE source_id=old.id;
            DELETE FROM catalog WHERE source_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS discard_document AFTER DELETE ON documents BEGIN
            DELETE FROM passages WHERE source_id=old.id;
            DELETE FROM catalog WHERE source_id=old.id;
        END;
    `)
}

/** Only the visible projection may be indexed. No original data goes into full text search. */
function replace(db:Database,id:string,revision:number,hits:Hit[]):void {
    db.run('DELETE FROM passages WHERE source_id=?',[id])
    const put=db.query('INSERT INTO passages VALUES(?,?,?,?,?,?)')
    for(const entry of hits){
        const {title,text,kind,...meta}=entry
        const attributes=[entry.tool,entry.project,entry.environment,entry.path,entry.source,...(entry.tags??[])].filter(Boolean).join(' ')
        put.run(title,text,attributes,id,kind,JSON.stringify(meta))
    }
    db.run('INSERT OR REPLACE INTO catalog VALUES(?,?)',[id,revision])
}

/** Refresh an edited session immediately to keep redactions and search consistent. */
export function catalog_session(db:Database,session:Session):void {
    if(!session.live)replace(db,session.id,session.revision,sessionHits(visible_session(session),'','search'))
}

/** Index paragraphs with heading and revision so each citation opens exactly what was used. */
export function catalog_document(db:Database,doc:DocumentVersion):void {
    let heading=''
    const hits:Hit[]=sections(doc.body).map((text,index)=>{
        const title=text.match(/^#{1,6}\s+(.+)/m)?.[1]
        if(title)heading=title
        return {sessionId:'',title:doc.path,text,kind:'document',score:1,heading,path:doc.path,
            created:doc.created,version:doc.revision,source:'document',url:'/documents/'+doc.id+'#section-'+index,at:0}
    })
    replace(db,doc.id,doc.revision,hits)
}
