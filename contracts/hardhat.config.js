require('@nomicfoundation/hardhat-ethers');
require('@nomicfoundation/hardhat-chai-matchers');
const {subtask}=require('hardhat/config');
const {TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD}=require('hardhat/builtin-tasks/task-names');
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD).setAction(async(args,_hre,runSuper)=>{
  if(args.solcVersion!=='0.8.39') return runSuper(args);
  // Only the integration workflow supplies a checksum-verified Linux binary.
  const compilerPath = process.env.FUSION_FIXTURE_SOLC;
  if (process.env.GITHUB_JOB === 'integration' && compilerPath) {
    return { compilerPath, isSolcJs: false, version: args.solcVersion, longVersion: '0.8.39+commit.ce47f2c8.Linux.g++' };
  }
  return {compilerPath:require.resolve('solc/soljson.js'),isSolcJs:true,version:'0.8.39',longVersion:require('solc').version()};
});
module.exports={
  solidity:{version:'0.8.39',settings:{optimizer:{enabled:true,runs:200},viaIR:true,evmVersion:'cancun'}},
  networks:{hardhat:{chainId:31337,hardfork:'cancun',initialBaseFeePerGas:0},
    ...(process.env.BASE_RPC_URL ? {base:{url:process.env.BASE_RPC_URL,chainId:8453,accounts:[]}} : {})},
  mocha:{timeout:120000}
};
