function identityKey(userId, id, isNumber) {
  return JSON.stringify([String(userId), String(id), isNumber === true]);
}

export function analyzeTaskGraph(rows) {
  const byIdentity = new Map();
  const invalidRows = [];
  const danglingParents = [];
  for (const row of rows) {
    const hasParentId = row.parent_task_id !== null && row.parent_task_id !== undefined;
    const hasParentFlag = row.parent_task_id_is_number !== null && row.parent_task_id_is_number !== undefined;
    if ((row.id_is_number !== true && row.id_is_number !== false)
      || hasParentId !== hasParentFlag
      || row.user_id === null || row.user_id === undefined
      || row.id === null || row.id === undefined) {
      invalidRows.push(row);
      continue;
    }
    const key = identityKey(row.user_id, row.id, row.id_is_number);
    if (byIdentity.has(key)) invalidRows.push(row);
    else byIdentity.set(key, row);
  }

  for (const row of byIdentity.values()) {
    if (row.parent_task_id === null || row.parent_task_id === undefined) continue;
    const parentKey = identityKey(row.user_id, row.parent_task_id, row.parent_task_id_is_number);
    if (!byIdentity.has(parentKey)) {
      danglingParents.push({
        user_id: row.user_id,
        id: row.id,
        id_is_number: row.id_is_number,
        parent_task_id: row.parent_task_id,
        parent_task_id_is_number: row.parent_task_id_is_number,
      });
    }
  }

  const cycles = [];
  const completed = new Set();
  for (const [startKey, startRow] of byIdentity) {
    if (completed.has(startKey)) continue;
    const path = [];
    const pathIndex = new Map();
    let currentKey = startKey;
    while (byIdentity.has(currentKey) && !completed.has(currentKey)) {
      if (pathIndex.has(currentKey)) {
        cycles.push(path.slice(pathIndex.get(currentKey)).map((key) => {
          const item = byIdentity.get(key);
          return { user_id: item.user_id, id: item.id, id_is_number: item.id_is_number };
        }));
        break;
      }
      pathIndex.set(currentKey, path.length);
      path.push(currentKey);
      const row = byIdentity.get(currentKey);
      if (row.parent_task_id === null || row.parent_task_id === undefined) break;
      currentKey = identityKey(row.user_id, row.parent_task_id, row.parent_task_id_is_number);
    }
    for (const key of path) completed.add(key);
    if (startRow.parent_task_id === null || startRow.parent_task_id === undefined) completed.add(startKey);
  }

  return {
    acyclic: cycles.length === 0 && invalidRows.length === 0,
    cycles,
    invalidRows,
    danglingParents,
    typedGraphValid: cycles.length === 0 && invalidRows.length === 0 && danglingParents.length === 0,
    typedNodeCount: byIdentity.size,
  };
}

export function isTaskGraphAcyclic(rows) {
  return analyzeTaskGraph(rows).acyclic;
}
