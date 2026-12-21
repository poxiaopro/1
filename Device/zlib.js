// ZIP project import/export uses fflate. Gzip is intentionally unavailable in the project shell.
export const constants={}
export function gunzipSync(){throw Error('终端不支持 gzip')}
export const gzipSync=gunzipSync
