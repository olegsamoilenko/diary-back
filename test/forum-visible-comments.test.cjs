const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const src=require('node:fs').readFileSync('src/forum/services/forum-comments.service.ts','utf8');
test('removed replies disappear and removed roots survive only with published replies',()=>{
  const db=new DatabaseSync(':memory:');
  const predicate=src.match(/`(\(comment.status = :published[^\x60]+)`/)[1]
    .replace(':...removedStatuses',"'removed_by_author','removed_by_moderator'");
  db.exec(`CREATE TABLE forum_comments(id INTEGER, topic_id INTEGER, parent_comment_id INTEGER, status TEXT, deleted_at INTEGER);
    INSERT INTO forum_comments VALUES
    (1,1,NULL,'published',NULL),(2,1,1,'removed_by_author',NULL),
    (3,1,NULL,'removed_by_author',NULL),(4,1,3,'published',NULL),
    (5,1,NULL,'removed_by_moderator',NULL),(6,1,5,'published',1),
    (7,1,5,'removed_by_author',NULL),(8,1,1,'removed_by_moderator',NULL)`);
  const ids=()=>db.prepare('SELECT comment.id FROM forum_comments comment WHERE comment.deleted_at IS NULL AND '+predicate+' ORDER BY comment.id').all({published:'published'}).map(row=>row.id);
  assert.deepEqual(ids(),[1,3,4]);
  db.exec("UPDATE forum_comments SET status='removed_by_author' WHERE id=4");
  assert.deepEqual(ids(),[1]);
  db.close();
});
