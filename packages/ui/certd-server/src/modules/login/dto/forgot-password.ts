import { CommonException } from "@certd/lib-server";
import { getSchema, Rule, RuleType } from "@midwayjs/validate";

export class ForgotPasswordReq {
  @Rule(RuleType.string().valid("mobile", "email").strict().required())
  type: "mobile" | "email";

  @Rule(
    RuleType.string()
      .strict()
      .required()
      .when("type", {
        is: "mobile",
        then: RuleType.string().pattern(/^\d{1,20}$/),
        otherwise: RuleType.string()
          .email({ tlds: { allow: false } })
          .max(100),
      })
  )
  input: string;

  @Rule(
    RuleType.string()
      .pattern(/^\d{1,4}$/)
      .strict()
      .when("type", { is: "mobile", then: RuleType.required() })
  )
  phoneCode?: string;

  @Rule(RuleType.string().pattern(/\S/).strict().required())
  validateCode: string;

  @Rule(RuleType.string().pattern(/\S/).strict().required())
  password: string;

  @Rule(RuleType.string().pattern(/\S/).strict().required())
  confirmPassword: string;

  static validate(data: ForgotPasswordReq): void {
    // Controller 消费验证码前和 Service 查询用户前复用同一规则，禁止空条件进入数据库。
    const schema = getSchema(ForgotPasswordReq).required();
    const { error } = schema.validate(data, { convert: false });
    if (error) {
      throw new CommonException("找回密码参数不完整或格式错误");
    }
    if (data.password !== data.confirmPassword) {
      throw new CommonException("两次输入的密码不一致");
    }
  }
}
