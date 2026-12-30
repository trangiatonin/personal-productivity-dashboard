export const NOTE_NULL_MATRIX = Object.freeze([
  { type: null, id: null, flag: null, valid: true, name: "NULL / NULL / NULL" },
  { type: null, id: null, flag: false, valid: false, name: "NULL / NULL / false" },
  { type: null, id: "target", flag: null, valid: false, name: "NULL / non-NULL / NULL" },
  { type: null, id: "target", flag: false, valid: false, name: "NULL / non-NULL / false" },
  { type: "tasks", id: null, flag: null, valid: false, name: "non-NULL / NULL / NULL" },
  { type: "tasks", id: null, flag: false, valid: false, name: "non-NULL / NULL / false" },
  { type: "tasks", id: "target", flag: null, valid: false, name: "non-NULL / non-NULL / NULL" },
  { type: "tasks", id: "target", flag: false, valid: true, name: "non-NULL / non-NULL / false" },
]);

export const NOTE_NUMERIC_FLAG_TRUE = Object.freeze({ type: "tasks", id: "target", flag: true, valid: true, name: "numeric task ID / true" });
export const NOTE_LINK_CASES = Object.freeze([...NOTE_NULL_MATRIX, NOTE_NUMERIC_FLAG_TRUE]);

export const SUPPORTED_NOTE_LINK_TYPES = Object.freeze(["tasks", "goals", "projects"]);
