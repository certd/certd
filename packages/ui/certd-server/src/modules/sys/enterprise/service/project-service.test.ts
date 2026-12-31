import assert from "node:assert/strict";
import { ProjectService } from "./project-service.js";

describe("ProjectService 项目权限变更", () => {
  const context = { userId: 1001, projectId: 4 };

  function setup() {
    const service = new ProjectService();
    const project = { id: context.projectId, adminId: 1000, disabled: false };
    const state = { member: { permission: "admin", status: "approved" } as { permission: string; status: string } | null };
    Object.assign(service, {
      findOne: async () => ({ ...project }),
      projectMemberService: { getMember: async () => state.member },
    });
    return { service, project, state };
  }

  it("退出或移除后立即拒绝读取", async () => {
    const { service, state } = setup();
    assert.equal(await service.checkAdminPermission(context), true);
    state.member = null;
    await assert.rejects(service.checkReadPermission(context), /还不是项目.*的成员/);
  });

  it("降权后仅保留当前角色允许的操作", async () => {
    const { service, state } = setup();
    await service.checkAdminPermission(context);
    state.member = { permission: "write", status: "approved" };
    await assert.rejects(service.checkAdminPermission(context), /权限不足/);
    assert.equal(await service.checkWritePermission(context), true);
    state.member.permission = "read";
    await assert.rejects(service.checkWritePermission(context), /权限不足/);
    assert.equal(await service.checkReadPermission(context), true);
  });

  it("重新待审批时拒绝访问，批准后恢复读取", async () => {
    const { service, state } = setup();
    await service.checkReadPermission(context);
    state.member = { permission: "read", status: "pending" };
    await assert.rejects(service.checkReadPermission(context), /还不是项目/);
    state.member.status = "approved";
    assert.equal(await service.checkReadPermission(context), true);
  });

  it("项目禁用后立即拒绝普通成员，创建者仍可管理", async () => {
    const { service, project } = setup();
    await service.checkWritePermission(context);
    project.disabled = true;
    await assert.rejects(service.checkReadPermission(context), /项目已禁用/);
    const owner = { ...context, userId: project.adminId };
    assert.equal(await service.checkAdminPermission(owner), true);
  });
});
