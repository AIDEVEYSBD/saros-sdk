# Saros SDK

Clients for running an agent you wrote under the Saros platform: its run record, cost accounting, policy, approval gates and model gateway.

- **Python**: [`python/`](python/README.md). One file, standard library only, Python 3.9+.
- **TypeScript**: [`typescript/`](typescript/README.md).
- **Any other language**: every call is a plain HTTP request, described in [`WIRE.md`](WIRE.md).

## Install (Python)

```sh
pip install https://github.com/AIDEVEYSBD/saros-sdk/releases/download/v0.3.0/agentfactory_sdk-0.3.0-py3-none-any.whl
```

or from source:

```sh
pip install "git+https://github.com/AIDEVEYSBD/saros-sdk.git#subdirectory=python"
```

It imports as `agentfactory_sdk`. You need an agent key (`afatt_…`) from your platform admins before it can do anything.
