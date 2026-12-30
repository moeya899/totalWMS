<script setup>
import InfoTip from '../components/InfoTip.vue'
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>权限</h2>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>角色权限表</h3></div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>角色</th><th>浏览与查询</th><th>业务写操作</th><th>账号 / 期间 / 日志与备份</th></tr></thead>
          <tbody>
            <tr><td>管理员</td><td>允许</td><td>允许</td><td>高级功能全部可用：账号管理、期间概览 / 结账开期、权限、日志与备份；可备份到本地 / 服务器、下载快照与备份、校验、恢复</td></tr>
            <tr><td>观察者</td><td>允许（只读）</td><td>禁止（服务端拒绝）</td><td>高级功能可进入：账号仅可见本人且仅可改本人密码；期间概览 / 权限 / 日志只读；结账开期、备份到本地 / 服务器、下载 JSON 快照或服务器备份、校验、恢复均禁止（前端不可用、服务端拒绝）；不触发任何自动备份</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <InfoTip place="left" :width="480">登录成功后签发随机会话令牌：服务端只在数据库中保存令牌的 SHA-256 哈希，接口调用通过请求头携带；受保护的静态展示页另用 HttpOnly Cookie 做登录门禁。口令以 PBKDF2 加盐哈希保存，不可逆。普通会话 30 分钟无操作过期，勾选「记住登录」为 30 天滑动有效期。观察者与管理员共用同一套数据接口，业务写操作由服务端统一拦截。「高级功能」分组对所有已登录账号开放；观察者的账号列表在服务端按本人行过滤，账号 / 显示名 / 权限组 / 组别 / 状态只读，只能通过当前密码修改本人密码。完整数据库备份与 JSON 快照属管理员专属：观察者不能备份到本地、不能新增服务器备份（含登录自动备份）、不能下载快照 / 备份或恢复，直接调用接口同样被拒绝。</InfoTip>
      </div>
    </div>
  </div>
</template>
