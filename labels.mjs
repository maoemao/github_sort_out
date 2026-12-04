/**
 * 多选主题与个人用途标签规范化及校验模块：
 * - 内部以数组和 SQLite 关联表保存完整集合；
 * - 同时保留首项标量字段 category / personalUse 以兼容旧版结构。
 */
import { CATEGORIES } from './lib.mjs';
export const USES = ['未标记','正在开发','近期学习','参考代码','收藏备用','待整理'];
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);
const unique=values=>[...new Set(values)];
export function labelValues(patch,previous={}) {
  const themes=own(patch,'categories')?patch.categories:own(patch,'category')?[patch.category]:previous.categories||[previous.category];
  const uses=own(patch,'personalUses')?patch.personalUses:own(patch,'personalUse')?[patch.personalUse]:previous.personalUses||[previous.personalUse];
  const categories=unique((Array.isArray(themes)?themes:[]).filter(v=>CATEGORIES.includes(v)));
  const personalUses=unique((Array.isArray(uses)?uses:[]).filter(v=>USES.includes(v)&&v!=='未标记'));
  if(!categories.length)categories.push('其他与待确认');
  // 旧标量字段保留首项供老客户端读取，数组和关联表是完整标签集合。
  return {categories,personalUses,category:categories[0],personalUse:personalUses[0]||'未标记'};
}
export function validateLabelPatch(input) {
  const patch={};
  for(const [key,allowed]of [['categories',CATEGORIES],['personalUses',USES]])if(own(input,key)){
    if(!Array.isArray(input[key])||input[key].length>allowed.length||input[key].some(v=>typeof v!=='string'||!allowed.includes(v))){const error=new Error();error.safeMessage=key==='categories'?'主题必须是有效分类组成的数组。':'个人用途必须是有效用途组成的数组。';throw error;}
    patch[key]=unique(input[key]);
  }
  for(const [key,allowed]of [['category',CATEGORIES],['personalUse',USES]])if(own(input,key)){
    if(!allowed.includes(input[key])){const error=new Error();error.safeMessage='主题或用途无效。';throw error;}
    if(!own(patch,key==='category'?'categories':'personalUses'))patch[key]=input[key];
  }
  return patch;
}
