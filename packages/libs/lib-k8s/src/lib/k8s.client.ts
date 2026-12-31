import { CoreV1Api, KubeConfig, NetworkingV1Api, V1Ingress, V1Secret, KubernetesObjectApi, loadYaml, KubernetesObject } from "@kubernetes/client-node";
import dns from "dns";
import { ILogger } from "@certd/basic";
import { merge } from "lodash-es";

export type K8sClientOpts = {
  kubeConfigStr: string;
  logger: ILogger;
  //{  [domain]:{ip:'xxx.xx.xxx'} }
  //暂时没用
  lookup?: any;
  skipTLSVerify?: boolean;
  debug?: boolean;
};

type KubeConfigEntries = {
  users?: { user?: Record<string, unknown> }[];
  clusters?: { cluster?: Record<string, unknown> }[];
};

function checkInlineCredentials(config: string) {
  // SDK 在 loadFromString 时就可能读取 token 文件，必须先检查原始配置。
  const entries = loadYaml<KubeConfigEntries>(config);
  if (Array.isArray(entries?.users)) {
    const forbiddenFields = ["exec", "auth-provider", "token-file", "tokenFile", "client-certificate", "client-key"];
    for (const entry of entries.users) {
      const user = entry?.user;
      if (user == null) {
        continue;
      }
      for (const field of forbiddenFields) {
        if (Object.hasOwn(user, field)) {
          throw new Error(`kubeconfig 不支持字段 ${field}，请使用内联凭据`);
        }
      }
    }
  }
  if (Array.isArray(entries?.clusters)) {
    for (const entry of entries.clusters) {
      const cluster = entry?.cluster;
      if (cluster != null && Object.hasOwn(cluster, "certificate-authority")) {
        throw new Error("kubeconfig 不支持字段 certificate-authority，请使用内联凭据");
      }
    }
  }
}

export class K8sClient {
  kubeconfig!: KubeConfig;
  kubeConfigStr: string;
  lookup!: (hostnameReq: any, options: any, callback: any) => void;
  client!: CoreV1Api;
  logger: ILogger;
  skipTLSVerify?: boolean;
  debug?: boolean;
  constructor(opts: K8sClientOpts) {
    this.kubeConfigStr = opts.kubeConfigStr;
    this.logger = opts.logger;
    this.setLookup(opts.lookup);
    this.skipTLSVerify = opts.skipTLSVerify;
    this.debug = opts.debug;
    this.init();
  }

  init() {
    const kubeconfig = this.getKubeConfig();
    this.client = kubeconfig.makeApiClient(CoreV1Api);
  }

  getKubeConfig() {
    checkInlineCredentials(this.kubeConfigStr);
    const kubeconfig = new KubeConfig();
    kubeconfig.loadFromString(this.kubeConfigStr);
    this.kubeconfig = kubeconfig;

    try {
      if (this.skipTLSVerify == true) {
        for (const cluster of kubeconfig.getClusters()) {
          // @ts-ignore
          cluster["skipTLSVerify"] = this.skipTLSVerify;
        }
      }
    } catch (e) {
      this.logger.warn("skipTLSVerify error", e);
    }
    return kubeconfig;
  }

  getKubeClient() {
    const kc = this.getKubeConfig();
    const client = KubernetesObjectApi.makeApiClient(kc);
    return client;
  }

  async apply(manifest: string) {
    const yml = loadYaml<KubernetesObject>(manifest);
    const client = this.getKubeClient();
    try {
      this.logger.info("apply yaml:", yml);
      await client.create(yml);
    } catch (e) {
      if (e.response?.body?.reason === "AlreadyExists") {
        //patch
        this.logger.info("patch existing resource: ", yml.metadata?.name);
        const existing = await client.read(yml as any);
        if (!yml.metadata) {
          yml.metadata = {};
        }
        yml.metadata.resourceVersion = existing.body.metadata.resourceVersion;
        const res = await client.patch(yml);
        return res?.body;
      }
      throw e;
    }
  }

  async applyPatch(manifest: string) {
    const yml = loadYaml<KubernetesObject>(manifest);
    const client = this.getKubeClient();
    this.logger.info("patch yaml:", yml);
    const existing = await client.read(yml as any);
    if (!yml.metadata) {
      yml.metadata = {};
    }
    yml.metadata.resourceVersion = existing.body.metadata.resourceVersion;
    if (this.debug) {
      this.logger.info("patch yaml body:", JSON.stringify(yml));
    }
    const res = await client.patch(yml);
    return res?.body;
  }

  /**
   *
   * @param localRecords {  [domain]:{ip:'xxx.xx.xxx'} }
   */
  setLookup(localRecords: { [key: string]: { ip: string } }) {
    if (localRecords == null) {
      return;
    }
    this.lookup = (hostnameReq: any, options: any, callback: any) => {
      this.logger.info("custom lookup", hostnameReq, localRecords);
      if (localRecords[hostnameReq]) {
        this.logger.info("local record", hostnameReq, localRecords[hostnameReq]);
        callback(null, localRecords[hostnameReq].ip, 4);
      } else {
        dns.lookup(hostnameReq, options, callback);
      }
    };
  }

  /**
   * 查询 secret列表
   * @param opts = {namespace:default}
   * @returns secretsList
   */
  async getSecrets(opts: { namespace: string }) {
    const namespace = opts.namespace || "default";
    return await this.client.listNamespacedSecret(namespace);
  }

  /**
   * 创建Secret
   * @param opts {namespace:default, body:yamlStr}
   */
  async createSecret(opts: { namespace: string; body: V1Secret }) {
    const namespace = opts.namespace || "default";
    this.logger.info("create secret:", opts.body.metadata);
    if (this.debug) {
      this.logger.info("create secret body:", JSON.stringify(opts.body));
    }
    const created = await this.client.createNamespacedSecret(namespace, opts.body);
    this.logger.info("new secrets:", opts.body.metadata);
    return created.body;
  }

  // async updateSecret(opts: any) {
  //   const namespace = opts.namespace || 'default';
  //   const secretName = opts.secretName;
  //   if (secretName == null) {
  //     throw new Error('secretName 不能为空');
  //   }
  //   return await this.client.replaceNamespacedSecret(secretName, namespace, opts.body);
  // }

  async patchSecret(opts: { namespace: string; secretName: string; body: V1Secret; createOnNotFound?: boolean }) {
    const namespace = opts.namespace || "default";
    const secretName = opts.secretName;
    if (secretName == null) {
      throw new Error("secretName 不能为空");
    }
    this.logger.info("patch secret:", secretName, namespace);
    let oldSecret: any = null;
    try {
      oldSecret = await this.client.readNamespacedSecret(secretName, namespace);
    } catch (e) {
      //@ts-ignore
      if (e.response?.body?.code === 404) {
        this.logger.warn(`secret ${secretName} 不存在`);
        if (opts.createOnNotFound) {
          //没有找到，则创建
          const body = merge(
            {
              type: "kubernetes.io/tls",
            },
            opts.body
          );
          if (this.debug) {
            this.logger.info("create secret:", JSON.stringify(body));
          }
          const res = await this.createSecret({ namespace, body });
          this.logger.info(`secret ${secretName} 已创建`);
          return res;
        }

        throw new Error(`secret ${secretName} 不存在`);
      }
      throw e;
    }

    const newSecret = merge(oldSecret.body, opts.body);
    if (this.debug) {
      this.logger.info("patch secret:", JSON.stringify(newSecret));
    }
    const res = await this.client.replaceNamespacedSecret(secretName, namespace, newSecret);
    this.logger.info(`secret ${secretName} 已更新`);
    return res.body;
  }

  async getIngressList(opts: { namespace: string }) {
    const namespace = opts.namespace || "default";
    const client = this.kubeconfig.makeApiClient(NetworkingV1Api);
    const res = await client.listNamespacedIngress(namespace);
    this.logger.info("ingress list get:", res.body);
    return res.body;
  }

  // async getIngress(opts: { namespace: string; ingressName: string }) {
  //   const namespace = opts.namespace || 'default';
  //   const ingressName = opts.ingressName;
  //   if (!ingressName) {
  //     throw new Error('ingressName 不能为空');
  //   }
  //   const client = this.kubeconfig.makeApiClient(NetworkingV1Api);
  //   const res = await client.listNamespacedIngress();
  //   return await this.client.apis.extensions.v1beta1.namespaces(namespace).ingresses(ingressName).get();
  // }

  async patchIngress(opts: { namespace: string; ingressName: string; body: V1Ingress }) {
    const namespace = opts.namespace || "default";
    const ingressName = opts.ingressName;
    if (!ingressName) {
      throw new Error("ingressName 不能为空");
    }
    this.logger.info("patch ingress:", ingressName, namespace);
    const client = this.kubeconfig.makeApiClient(NetworkingV1Api);
    const oldIngress = await client.readNamespacedIngress(ingressName, namespace);
    const newIngress = merge(oldIngress.body, opts.body);
    if (this.debug) {
      this.logger.info("patch ingress:", JSON.stringify(newIngress));
    }
    const res = await client.replaceNamespacedIngress(ingressName, namespace, newIngress);

    this.logger.info("ingress patched", opts.body);
    return res;
  }

  async restartIngress(namespace: string, ingressNames: string[], labels: any) {
    const body = {
      metadata: {
        labels: {
          ...labels,
        },
      },
    };
    for (const ingress of ingressNames) {
      this.logger.info(`ingress 开始重启:${ingress}`);
      await this.patchIngress({ namespace, ingressName: ingress, body });
      this.logger.info(`ingress已重启:${ingress}`);
    }
  }
}
