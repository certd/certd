import SynologyIdDeviceGetter from "./synology/device-id-getter.vue";
import RemoteAutoComplete from "./common/remote-auto-complete.vue";
import RemoteSelect from "./common/remote-select.vue";
import RemoteInput from "./common/remote-input.vue";
import RemoteTreeSelect from "./common/remote-tree-select.vue";
import CertDomainsGetter from "./common/cert-domains-getter.vue";
import DomainSelector from "./common/domain-selector.vue";
import OutputSelector from "/@/components/plugins/common/output-selector/index.vue";
import DnsProviderSelector from "/@/components/plugins/cert/dns-provider-selector/index.vue";
import DomainsVerifyPlanEditor from "/@/components/plugins/cert/domains-verify-plan-editor/index.vue";
import LocalCaSelector from "/@/components/plugins/cert/local-ca-selector/index.vue";
import AccessSelector from "/@/views/certd/access/access-selector/index.vue";
import InputPassword from "./common/input-password.vue";
import CertInfoUpdater from "/@/views/certd/pipeline/cert-upload/index.vue";
import ApiTest from "./common/api-test.vue";
import RefreshInput from "./common/refresh-input.vue";
import ParamsShow from "./common/params-show.vue";
import TemplateTextarea from "./common/template-textarea.vue";
import RsaKeyGenerator from "./common/rsa-key-generator.vue";
export * from "./cert/index.js";
export default {
  install(app: any) {
    app.component("OutputSelector", OutputSelector);
    app.component("DnsProviderSelector", DnsProviderSelector);
    app.component("DomainsVerifyPlanEditor", DomainsVerifyPlanEditor);
    app.component("LocalCaSelector", LocalCaSelector);
    app.component("AccessSelector", AccessSelector);
    app.component("CertInfoUpdater", CertInfoUpdater);

    app.component("ApiTest", ApiTest);
    app.component("RefreshInput", RefreshInput);

    app.component("SynologyDeviceIdGetter", SynologyIdDeviceGetter);
    app.component("RemoteAutoComplete", RemoteAutoComplete);
    app.component("RemoteSelect", RemoteSelect);
    app.component("RemoteTreeSelect", RemoteTreeSelect);
    app.component("RemoteInput", RemoteInput);
    app.component("CertDomainsGetter", CertDomainsGetter);
    app.component("DomainSelector", DomainSelector);
    app.component("InputPassword", InputPassword);
    app.component("ParamsShow", ParamsShow);
    app.component("TemplateTextarea", TemplateTextarea);
    app.component("RsaKeyGenerator", RsaKeyGenerator);
  },
};
