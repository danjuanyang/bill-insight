/* classify.js — 消费类目归类：平台自带类目优先，缺失时走关键词词库
 * 逐行移植自 core/classify.py（135 行），词库原样搬，命中理由保留。
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};

  // 顺序即优先级：越具体的规则放越前
  var RULES = [
    ['餐饮美食', ['美团外卖', '饿了么', '外卖', '肯德基', '麦当劳', '星巴克', '瑞幸', '喜茶',
      '蜜雪冰城', '茶百道', '古茗', '奈雪', 'coco', '奶茶', '咖啡', '火锅', '烧烤',
      '餐厅', '饭店', '酒楼', '食堂', '小吃', '面馆', '汉堡', '披萨', '麦当劳',
      '早餐', '奶茶店', '甜品', '烘焙', '面包', '老乡鸡', '真功夫', '吉野家',
      '沙县', '兰州拉面', '米线', '麻辣烫', '饭店', '餐饮', 'food', 'restaurant']],
    ['交通出行', ['滴滴', '高德打车', '曹操出行', 'T3出行', '花小猪', '首汽', '出租车', '地铁',
      '公交', '12306', '铁路', '高铁', '火车', '航空', '机票', '航班', '机场',
      '加油', '中国石化', '中国石油', '壳牌', '停车', '高速', 'ETC', '共享单车',
      '哈啰', '青桔', '摩拜', '顺风车', '车费', '打车', '交通']],
    ['购物百货', ['淘宝', '天猫', '京东', '拼多多', '唯品会', '苏宁', '网易严选', '得物',
      '亚马逊', '亚马逊', 'shopee', '闲鱼', '抖音商城', '小红书', '商城', '百货',
      '购物', '网购', '电商']],
    ['日用生活', ['超市', '盒马', '永辉', '沃尔玛', '家乐福', '大润发', '华润万家', '物美',
      '钱大妈', '菜市场', '生鲜', '水果', '蔬菜', '粮油', '日用品', '纸巾',
      '洗衣', '家政', '保洁', '快递', '顺丰', '菜鸟', '邮政', '水费', '电费',
      '燃气', '煤气', '自来水', '物业', '垃圾处理', '维修', '五金',
      '便利店', '罗森', '7-eleven', '杂货',
      '房租', '租金', '房贷', '房东', '押金']],
    ['休闲娱乐', ['电影', '影院', '万达影城', 'CGV', '猫眼', '淘票票', 'KTV', '酒吧', 'livehouse',
      '演唱会', '门票', '景区', '旅游', '酒店', '民宿', '携程', '去哪儿', '飞猪',
      'airbnb', 'steam', '游戏', '腾讯游戏', '网易游戏', 'playstation', 'switch',
      '爱奇艺', '腾讯视频', '优酷', '芒果tv', 'bilibili', '哔哩哔哩', '网易云音乐',
      'qq音乐', 'spotify', '会员', '健身', '瑜伽', '游泳', '球馆', '桌游', '剧本杀',
      '密室', '按摩', '足疗', '洗浴', '宠物']],
    ['医疗健康', ['医院', '门诊', '挂号', '诊所', '药房', '药店', '大药房', '医药', '体检',
      '口腔', '牙科', '眼科', '中医', '疫苗', '医保', '健康', '医疗', '护理',
      '心理咨询', '检验', '影像']],
    ['教育培训', ['学费', '培训', '课程', '网课', '教育', '学校', '幼儿园', '大学', '学院',
      '书店', '图书', '当当', '得到', '极客时间', '考试', '报名费', '驾校',
      '钢琴', '美术', '辅导', '家教', '文具']],
    ['通讯数码', ['中国移动', '中国联通', '中国电信', '话费', '流量', '宽带', '手机充值',
      'apple', '小米', '华为', '数码', '电脑', '笔记本', '显示器', '耳机',
      '充电', '数据线', '路由器', '京东通讯']],
    ['服饰美妆', ['优衣库', 'zara', 'h&m', '耐克', 'nike', '阿迪达斯', 'adidas', '李宁',
      '安踏', '服装', '服饰', '鞋', '内衣', '袜', '丝芙兰', '屈臣氏', '化妆品',
      '护肤', '彩妆', '香水', '美容', '理发', '美发', '美甲', '饰品', '箱包']],
    ['金融保险', ['信用卡还款', '花呗', '借呗', '还款', '理财', '基金', '定投', '股票',
      '证券', '保险', '保费', '余额宝', '零钱通', '理财通', '手续费', '利息',
      '贷款', '分期', '年费', '黄金', '存款', '转账手续费']],
    ['人情往来', ['红包', '转账', '亲属卡', '礼金', '份子钱', '打赏', '赞助', '代付',
      '收款', 'AA', '微信红包', '群收款']]
  ];

  var ALIPAY_MAP = {
    '餐饮美食': '餐饮美食', '交通出行': '交通出行', '日用百货': '日用生活',
    '服饰装扮': '服饰美妆', '文教娱乐': '休闲娱乐', '医疗健康': '医疗健康',
    '住房物业': '日用生活', '投资理财': '金融保险', '转账红包': '人情往来',
    '商业服务': '日用生活', '数码电器': '通讯数码', '运动户外': '休闲娱乐',
    '美容美发': '服饰美妆', '酒店旅游': '休闲娱乐', '爱车养车': '交通出行',
    '母婴亲子': '日用生活', '宠物': '休闲娱乐', '教育培训': '教育培训',
    '通讯物流': '通讯数码', '公共缴费': '日用生活', '其他': '其他'
  };
  var NON_CONSUME = ['人情往来', '金融保险'];
  var ALL_CATEGORIES = RULES.map(function (r) { return r[0]; }).concat(['其他']);
  var TYPE_HINTS = {
    '转账': '人情往来', '微信红包': '人情往来', '群收款': '人情往来', '亲属卡': '人情往来',
    '零钱通': '金融保险', '理财通': '金融保险', '信用卡还款': '金融保险',
    '扫二维码付款': null, '商户消费': null
  };
  // 注：Python TYPE_HINTS 里 零钱通/理财通/信用卡还款 映射为"金融保险"，
  // 此处按词库口径保持一致（原 Python 见 classify.py 第 76 行）。
  var MERCHANT_NOISE = /(有限公司|有限责任公司|股份公司|公司|集团|（中国）|\(中国\)|官方旗舰店|旗舰店|专营店|自营店)/g;

  function cleanMerchant(name) {
    name = String(name || '').trim();
    name = name.replace(MERCHANT_NOISE, '');
    return name.slice(0, 24) || '未知商户';
  }

  function classify(record) {
    var typeText = String(record.type || '').trim();
    var counterparty = String(record.counterparty || '').trim();
    var product = String(record.product || '').trim();
    var remark = String(record.remark || '').trim();

    if (typeText in ALIPAY_MAP) return [ALIPAY_MAP[typeText], '支付宝官方类目「' + typeText + '」'];

    var blobCp = counterparty.toLowerCase();
    var blobPd = product.toLowerCase();
    var blobRk = remark.toLowerCase();
    for (var pass = 0; pass < 3; pass++) {
      var blob = pass === 0 ? blobCp : pass === 1 ? blobPd : blobRk;
      var srcName = pass === 0 ? '商户' : pass === 1 ? '商品' : '备注';
      for (var i = 0; i < RULES.length; i++) {
        var cat = RULES[i][0], kws = RULES[i][1];
        for (var j = 0; j < kws.length; j++) {
          var k = kws[j].toLowerCase();
          if (blob.indexOf(k) >= 0) return [cat, srcName + '命中「' + kws[j] + '」'];
        }
      }
    }
    if (typeText in TYPE_HINTS && TYPE_HINTS[typeText]) return [TYPE_HINTS[typeText], '交易类型「' + typeText + '」'];
    if (typeText) return ['其他', '未匹配词库（类型：' + typeText + '）'];
    return ['其他', '未匹配词库'];
  }

  function isConsumeCategory(category) { return NON_CONSUME.indexOf(category) < 0; }

  BI.classify = {
    RULES: RULES, ALIPAY_MAP: ALIPAY_MAP, NON_CONSUME: NON_CONSUME,
    ALL_CATEGORIES: ALL_CATEGORIES, TYPE_HINTS: TYPE_HINTS,
    classify: classify, cleanMerchant: cleanMerchant, isConsumeCategory: isConsumeCategory
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = BI.classify;
})(typeof window !== 'undefined' ? window : globalThis);
