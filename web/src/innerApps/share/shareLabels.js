const terms = {
  label:'名称',value:'数值',previous:'上期数值',time:'时间',series:'系列',id:'编号',parent:'上级编号',
  source:'起点',target:'终点',name:'名称',date:'日期',unit:'单位',currency:'币种',sample:'示例名称',
  amount:'金额',price:'单价',count:'数量',total:'总计',status:'状态',result:'结果',totalBytes:'总容量（字节）',usedBytes:'已用（字节）',
};
export function fieldTitle(key, fields = {}) {
  const mapped = Object.keys(terms).find(k => fields[k] === key);
  const rate = /^(transfer|storage|traffic|compute)Per(GiB|GB|TB|Hour|Day|Month)$/i.exec(key);
  if (rate) {
    const kind = {transfer:'迁移',storage:'存储',traffic:'流量',compute:'计算'}[rate[1].toLowerCase()];
    const unit = {hour:'小时',day:'天',month:'月'}[rate[2].toLowerCase()] || rate[2];
    return `每 ${unit} ${kind}费用`;
  }
  if (Object.prototype.hasOwnProperty.call(terms,key)) return terms[key];
  return mapped && /^[A-Za-z_.]+$/.test(key) ? `${terms[mapped]}（${key}）` : key;
}
