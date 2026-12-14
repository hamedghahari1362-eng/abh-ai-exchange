  // The refused open must not change the schema. It may have touched file-level
  // settings such as journal_mode, which is why this asserts the schema version
  // and the column set rather than the bytes of the file.
  const verify = new DatabaseSync(dbPath);
  assert.equal(readUserVersion(verify), 99, 'a refused open must not rewrite the schema version');
  const columns = verify.prepare('PRAGMA table_info(items)').all();
  assert.deepEqual(
    columns.map((column) => column.name),
    ['id'],
    'a refused open must not add tables or columns',
  );
  verify.close();
