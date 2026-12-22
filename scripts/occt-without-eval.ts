import type { Plugin } from 'vite'

/**
 * occt-import-js builds its C++ bindings with `new Function`, which the app's
 * content security policy forbids. These are the closure forms of the same two
 * functions, so the policy can stay strict.
 */
const REPLACEMENTS: [from: RegExp, to: string][] = [
  [
    /let\[args,invokerFnBody\]=createJsInvoker\(argTypes,isClassMethodFunc,returns,isAsync\);args\.push\(invokerFnBody\);var invokerFn=newFunc\(Function,args\)\(\.\.\.closureArgs\);/,
    `var invokerFn=function(...given){
      var destructors=[];
      var wired=[];
      var first=isClassMethodFunc?1:2;
      for(var i=first;i<argCount;++i)wired.push(argTypes[i].toWireType(needsDestructorStack?destructors:null,i===1?this:given[i-2]));
      var rv=cppInvokerFunc(cppTargetFunc,...wired);
      if(needsDestructorStack)runDestructors(destructors);
      else for(var i=first;i<argCount;++i)if(argTypes[i].destructorFunction!==null)argTypes[i].destructorFunction(wired[i-first]);
      if(returns)return argTypes[0].fromWireType(rv);
    };`,
  ],
  [
    /var functionBody=`return function \(obj, func, destructorsRef, args\) \{\\n`;[\s\S]*?var invokerFunction=newFunc\(Function,params\)\(\.\.\.args\);/,
    `var invokerFunction=function(obj,func,destructorsRef,args){
      var values=[];
      var offset=0;
      for(var i=0;i<argCount;++i){values.push(types[i].readValueFromPointer(args+offset));offset+=types[i].argPackAdvance}
      var rv=kind===1?new func(...values):kind===0?func.call(obj,...values):func.call(...values);
      if(!retType.isVoid)return emval_returnValue(retType,destructorsRef,rv);
    };`,
  ],
]

export function occtWithoutEval(code: string): string {
  for (const [from, to] of REPLACEMENTS) {
    if (!from.test(code)) throw new Error('occt-import-js đã thay đổi: cập nhật scripts/occt-without-eval.ts')
    code = code.replace(from, () => to)
  }
  return code
}

/** The development server serves files as they are, and this one is CommonJS. */
const toModule = (code: string) => `${code.replace(/if\s*\(typeof exports\s*===?\s*['"]object['"][\s\S]*$/, '')}\nexport default occtimportjs;`

export const occtWithoutEvalPlugin = (): Plugin => ({
  name: 'occt-without-eval',
  enforce: 'pre',
  transform: (code, id) => (/occt-import-js\.js(\?|$)/.test(id) ? { code: toModule(occtWithoutEval(code)), map: null } : undefined),
})
