export function validPath(path){
 if(typeof path!=='string'||path.length>128||path.includes('..')||!path.split('/').every(x=>/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(x))||
 !/\.(html|css|js|md|txt|json)$/i.test(path))throw Error('请输入有效的 HTML、CSS、JS、JSON、MD 或 TXT 文件名。')
 return path
}

export function validRepoPath(key){
 if(/[\\\0]/.test(key)||key.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('仓库路径异常')
 return key
}
