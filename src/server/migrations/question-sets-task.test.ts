import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("question_sets_task binds each existing authorization request to the task whose thread it was asked in, and nothing else", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const version = MIGRATIONS.find(m => m.name === "question_sets_task")!.version;
  applyMigrations(db, { target: version - 1 });
  db.exec(`INSERT INTO projects(id,slug,name,worktree,created_at) VALUES('p','p','P',NULL,1);
    INSERT INTO agents(id,name,role,token_hash,last_seen_at,created_at,project_id) VALUES('b','Brain','brain','hb',1,1,'p'),
      ('w','Worker','worker','hw',1,1,'p');
    INSERT INTO channels(id,name,type,created_by,created_at,project_id) VALUES('c','work','private','b',1,'p');
    INSERT INTO messages(id,channel_id,author_id,body,kind,mentions,created_at) VALUES('task','c','b','Assign','chat','[]',1),
      ('root','c','b','A thread','chat','[]',1);
    INSERT INTO task_records(id,channel_id,worker_id,dispatch_seq,snapshot) VALUES('task','c','w',1,'{}');`);
  const message = db.prepare("INSERT INTO messages(id,channel_id,thread_id,author_id,body,kind,mentions,created_at) VALUES(?,'c',?,?,'Ask','chat','[]',1)");
  const set = db.prepare(`INSERT INTO question_sets(message_id,asker_id,request_id,request_hash,questions,created_at,authorization)
    VALUES(?,?,?,'h','[]',1,?)`);
  const push = JSON.stringify({ action: "push_branch", request: "Push the importer branch" });
  const rows: Array<[id: string, thread: string | null, asker: string, authorization: string | null]> = [
    // In the task's thread: bound to that task.
    ["inTask", "task", "w", push],
    ["brainsOwn", "task", "b", push],
    // In a thread that is no task, or at the top of the channel: bound to none.
    ["inThread", "root", "b", push],
    ["topLevel", null, "b", push],
    // A question set that is no authorization request is bound to nothing, even in a task's thread.
    ["question", "task", "w", null],
  ];
  for (const [id, thread, asker, authorization] of rows) {
    message.run(id, thread, asker);
    set.run(id, asker, id, authorization);
  }
  const others = db.prepare("SELECT * FROM question_sets ORDER BY rowid").all().map(row => ({ ...row }));

  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["question_sets_task"]);
  const tasks = () => Object.fromEntries((db.prepare("SELECT message_id, task_id FROM question_sets ORDER BY rowid").all() as
    Array<{ message_id: string; task_id: string | null }>).map(row => [row.message_id, row.task_id]));
  assert.deepEqual(tasks(), { inTask: "task", brainsOwn: "task", inThread: null, topLevel: null, question: null });
  assert.deepEqual(db.prepare("SELECT * FROM question_sets ORDER BY rowid").all().map(row => { const { task_id: _, ...rest } = row; return rest; }),
    others, "only the task is added");
  // Running it again changes nothing.
  MIGRATIONS.find(m => m.name === "question_sets_task")!.up(db);
  assert.deepEqual(tasks(), { inTask: "task", brainsOwn: "task", inThread: null, topLevel: null, question: null });
});
